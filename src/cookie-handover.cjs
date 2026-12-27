const { createHash, randomUUID } = require("node:crypto");

// Experimental, deliberately not connected to IPC. Callers must quarantine
// all authenticated requests, local media and competing logout/switch actions
// from before promotion until promotion or recovery has completed.
const authName =
  /^(?:(?:__Host-)?zenstream-(?:session|refresh)(?:-[a-z0-9-]+)?|userId|username|token)$/i;
const sessionName = /^(?:__Host-)?zenstream-session(?:-[a-z0-9-]+)?$/i;
const backupName =
  /^persist:zenstream-auth-backup-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const tenYears = 10 * 365 * 24 * 60 * 60;

function keys(upstream) {
  return {
    journal: "auth-cookie-handover:" + upstream,
    profile: "profile:" + upstream,
    cleanup: "logout-cleanup:" + upstream,
    offline: "offline:" + upstream,
    retired: "auth-cookie-backups:" + upstream,
    ack: "auth-cookie-pending-ack:" + upstream,
  };
}
function validateOrigin(origin) {
  const url = new URL(origin);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("Invalid cookie handover origin.");
  return url.origin;
}
function valueHash(value) {
  return createHash("sha256").update(value).digest("hex");
}
function metadata(cookie) {
  return {
    name: cookie.name,
    domain: cookie.domain,
    path: cookie.path || "/",
    hostOnly: cookie.hostOnly,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    session: cookie.session,
    expirationDate: cookie.expirationDate ?? null,
    valueHash: valueHash(cookie.value),
  };
}
function key(cookie) {
  return JSON.stringify([cookie.name, cookie.domain, cookie.path || "/"]);
}
async function authCookies(session) {
  return (await session.cookies.get({})).filter(
    (cookie) =>
      authName.test(cookie.name) &&
      cookie.domain?.replace(/^\./, "") === "127.0.0.1",
  );
}
function setDetails(origin, cookie, durableBackup = false) {
  const details = {
    url: origin + (cookie.path || "/"),
    name: cookie.name,
    value: cookie.value,
    path: cookie.path || "/",
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
  };
  if (!cookie.hostOnly) details.domain = cookie.domain;
  if (durableBackup && cookie.session)
    details.expirationDate = Math.floor(Date.now() / 1000) + tenYears;
  else if (!cookie.session && Number.isFinite(cookie.expirationDate))
    details.expirationDate = cookie.expirationDate;
  return details;
}
async function clearAuth(session, origin) {
  for (const cookie of await authCookies(session))
    await session.cookies.remove(origin + (cookie.path || "/"), cookie.name);
  if ((await authCookies(session)).length)
    throw new Error("Authentication cookies could not be cleared.");
}
async function writeCookies(session, origin, cookies, durableBackup = false) {
  for (const cookie of cookies)
    await session.cookies.set(setDetails(origin, cookie, durableBackup));
  await session.cookies.flushStore();
}
function verifyMetadata(expected, actual, backup = false) {
  if (!Array.isArray(expected) || expected.length !== actual.length)
    return false;
  const found = new Map(actual.map((cookie) => [key(cookie), cookie]));
  if (
    found.size !== actual.length ||
    new Set(expected.map(key)).size !== expected.length
  )
    return false;
  return expected.every((meta) => {
    const cookie = found.get(key(meta));
    return (
      cookie &&
      valueHash(cookie.value) === meta.valueHash &&
      cookie.secure === meta.secure &&
      cookie.httpOnly === meta.httpOnly &&
      cookie.sameSite === meta.sameSite &&
      cookie.hostOnly === meta.hostOnly &&
      ((backup && meta.session) ||
        (cookie.session === meta.session &&
          (meta.session ||
            Math.abs(cookie.expirationDate - meta.expirationDate) < 1)))
    );
  });
}

// Session cookies can disappear across an ordinary restart and persistent
// cookies can naturally expire while offline. Their absence is not a detected
// revocation; any cookie that remains must still match the committed identity.
function verifyAcknowledgementCookies(expected, actual) {
  if (!Array.isArray(expected)) return false;
  const present = new Set(actual.map(key));
  const now = Date.now() / 1000;
  const required = expected.filter((meta) => present.has(key(meta)) ||
    (!meta.session && meta.expirationDate > now));
  return verifyMetadata(required, actual);
}
function assertJournal(store, names, expected) {
  const current = store.get(names.journal, null);
  if (
    JSON.stringify(current) !== JSON.stringify(expected) ||
    store.get(names.cleanup, false) === true ||
    JSON.stringify(store.get(names.profile, null)) !==
      JSON.stringify(expected.oldProfile)
  )
    throw new Error("Account state changed during cookie handover.");
}
function retire(store, names, journal) {
  const list = store.get(names.retired, []);
  if (
    !Array.isArray(list) ||
    list.some((name) => typeof name !== "string" || !backupName.test(name))
  )
    throw new Error("Invalid backup cleanup list.");
  store.set(names.retired, [...new Set([...list, journal.backup])]);
  store.set(names.journal, null);
}
function readJournal(store, upstream, origin) {
  const journal = store.get(keys(upstream).journal, null);
  if (!journal) return null;
  // Chromium cookies are scoped to host, not port. A restarted gateway may
  // choose another loopback port while the selected server remains unchanged.
  validateOrigin(origin);
  if (
    journal.upstream !== upstream ||
    validateOrigin(journal.origin) !== journal.origin ||
    !backupName.test(journal.backup) ||
    !["preparing", "prepared"].includes(journal.phase) ||
    (journal.phase === "prepared" && !Array.isArray(journal.cookies))
  )
    throw new Error("Invalid cookie handover journal.");
  return journal;
}

/** Caller keeps requests quarantined on every failure until recover succeeds. */
async function promote({
  store,
  upstream,
  origin,
  primary,
  stage,
  expectedProfile,
  openBackup,
  checkpoint = async () => {},
}) {
  origin = validateOrigin(origin);
  const staged = stage?.session;
  const identity = stage?.identity?.user;
  const capabilities = stage?.capabilities;
  if (
    !identity?.id ||
    typeof identity.id !== "string" ||
    typeof capabilities?.enabled !== "boolean" ||
    stage?.login?.user?.id !== identity.id ||
    !staged ||
    (capabilities.enabled &&
      (typeof capabilities.serverInstanceId !== "string" ||
        !capabilities.serverInstanceId)) ||
    primary === staged
  )
    throw new Error("Invalid staged identity.");
  const names = keys(upstream);
  const stagedCookies = (await authCookies(staged)).filter(
    (cookie) => !["userId", "username", "token"].includes(cookie.name),
  );
  if (!stagedCookies.some((cookie) => sessionName.test(cookie.name)))
    throw new Error("Staged session cookie is missing.");
  const expires = Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60;
  for (const [name, value] of [
    ["userId", identity.id],
    [
      "username",
      (typeof identity.username === "string" && identity.username) ||
        "ZenStream",
    ],
  ]) {
    stagedCookies.push({
      name,
      value: encodeURIComponent(value),
      domain: "127.0.0.1",
      path: "/",
      hostOnly: true,
      secure: false,
      httpOnly: false,
      sameSite: "strict",
      session: false,
      expirationDate: expires,
    });
  }
  if (
    expectedProfile === undefined ||
    JSON.stringify(store.get(names.profile, null)) !==
      JSON.stringify(expectedProfile)
  )
    throw new Error("Account state changed during sign-in.");
  const oldProfile = expectedProfile;
  const journal = {
    upstream,
    origin,
    backup: "persist:zenstream-auth-backup-" + randomUUID(),
    phase: "preparing",
    oldProfile,
  };
  store.transaction(() => {
    if (
      store.get(names.journal, null) ||
      store.get(names.ack, null) ||
      store.get(names.cleanup, false) === true ||
      JSON.stringify(store.get(names.profile, null)) !==
        JSON.stringify(oldProfile)
    )
      throw new Error("Account handover is unavailable.");
    store.set(names.journal, journal);
  });
  await checkpoint("preparing");
  const backup = await openBackup(journal.backup);
  if (
    backup === primary ||
    backup === staged ||
    (await authCookies(backup)).length
  )
    throw new Error("Backup partition is not isolated and empty.");
  await primary.cookies.flushStore();
  const oldCookies = await authCookies(primary);
  await writeCookies(backup, origin, oldCookies, true);
  const meta = oldCookies.map(metadata);
  if (!verifyMetadata(meta, await authCookies(backup), true))
    throw new Error("Cookie backup could not be verified.");
  await checkpoint("backup-flushed");
  const prepared = { ...journal, phase: "prepared", cookies: meta };
  store.transaction(() => {
    assertJournal(store, names, journal);
    store.set(names.journal, prepared);
  });
  await checkpoint("prepared");
  await clearAuth(primary, origin);
  await checkpoint("primary-cleared");
  await writeCookies(primary, origin, stagedCookies);
  await checkpoint("primary-written");
  if (!verifyMetadata(stagedCookies.map(metadata), await authCookies(primary)))
    throw new Error("Staged cookies could not be verified.");
  let profile = null;
  const acknowledgement = {
    upstream,
    accountId: identity.id,
    username: (typeof identity.username === "string" && identity.username) || "ZenStream",
    serverId: capabilities.enabled ? capabilities.serverInstanceId : null,
    nonce: randomUUID(),
    cookies: stagedCookies.map(metadata),
  };
  store.transaction(() => {
    assertJournal(store, names, prepared);
    if (capabilities.enabled) {
      const legacy = JSON.stringify([
        capabilities.serverInstanceId,
        identity.id,
      ]);
      const scope =
        store.get("scope-owner:" + legacy, null) === upstream
          ? legacy
          : JSON.stringify([
              capabilities.serverInstanceId,
              identity.id,
              upstream,
            ]);
      profile = {
        scope,
        accountId: identity.id,
        username:
          (typeof identity.username === "string" && identity.username) ||
          "ZenStream",
        serverId: capabilities.serverInstanceId,
      };
    }
    store.set(names.profile, profile);
    store.set(names.offline, false);
    store.set(names.ack, acknowledgement);
    retire(store, names, prepared);
  });
  return { profile, acknowledgement };
}

function pendingAcknowledgement(store, upstream) {
  const names = keys(upstream);
  const pending = store.get(names.ack, null);
  if (!pending) return null;
  if (
    pending.upstream !== upstream ||
    typeof pending.accountId !== "string" ||
    !pending.accountId ||
    typeof pending.username !== "string" || !pending.username ||
    typeof pending.nonce !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      pending.nonce,
    ) ||
    !(
      pending.serverId === null ||
      (typeof pending.serverId === "string" && pending.serverId)
    ) ||
    !Array.isArray(pending.cookies) ||
    !pending.cookies.some((cookie) => sessionName.test(cookie.name)) ||
    !pending.cookies.some((cookie) => cookie.name === "userId" && cookie.path === "/" && cookie.valueHash === valueHash(encodeURIComponent(pending.accountId))) ||
    pending.cookies.some((cookie) => !cookie || typeof cookie.name !== "string" || !authName.test(cookie.name) ||
      cookie.domain !== "127.0.0.1" || typeof cookie.path !== "string" || !cookie.path.startsWith("/") ||
      typeof cookie.session !== "boolean" || typeof cookie.valueHash !== "string" || !/^[a-f0-9]{64}$/.test(cookie.valueHash) ||
      (!cookie.session && !Number.isFinite(cookie.expirationDate)))
  )
    throw new Error("Invalid account handover acknowledgement.");
  const profile = store.get(names.profile, null);
  if (
    pending.serverId === null
      ? profile !== null
      : profile?.accountId !== pending.accountId ||
        profile?.serverId !== pending.serverId
  )
    throw new Error("Account handover acknowledgement does not match profile.");
  return pending;
}

async function acknowledge(store, upstream, expected, primary) {
  const names = keys(upstream);
  if (
    !primary ||
    !verifyAcknowledgementCookies(expected?.cookies, await authCookies(primary))
  )
    throw new Error("Account handover cookies do not match.");
  store.transaction(() => {
    const pending = pendingAcknowledgement(store, upstream);
    if (
      !pending ||
      JSON.stringify(pending) !== JSON.stringify(expected) ||
      store.get(names.cleanup, false) === true ||
      store.get(names.journal, null)
    )
      throw new Error("Account handover acknowledgement changed.");
    store.set(names.ack, null);
  });
}

/** Restore the previous cookies before releasing quarantine after interruption. */
async function recover({ store, upstream, origin, primary, openBackup }) {
  origin = validateOrigin(origin);
  const names = keys(upstream);
  const journal = readJournal(store, upstream, origin);
  if (!journal) return false;
  assertJournal(store, names, journal);
  const backup = await openBackup(journal.backup);
  if (backup === primary) throw new Error("Backup partition is not isolated.");
  if (journal.phase === "prepared") {
    const saved = await authCookies(backup);
    if (!verifyMetadata(journal.cookies, saved, true))
      throw new Error("Cookie backup could not be verified.");
    const byKey = new Map(saved.map((cookie) => [key(cookie), cookie]));
    const original = journal.cookies.map((meta) => ({
      ...byKey.get(key(meta)),
      ...meta,
      value: byKey.get(key(meta)).value,
    }));
    await clearAuth(primary, origin);
    await writeCookies(primary, origin, original);
    if (!verifyMetadata(journal.cookies, await authCookies(primary)))
      throw new Error("Cookie restoration could not be verified.");
  }
  store.transaction(() => {
    assertJournal(store, names, journal);
    retire(store, names, journal);
  });
  return true;
}

/** Retry cleanup without losing the durable cleanup list on failure. */
async function cleanupBackups({ store, upstream, primary, openBackup }) {
  const names = keys(upstream);
  const list = store.get(names.retired, []);
  if (
    !Array.isArray(list) ||
    list.some((name) => typeof name !== "string" || !backupName.test(name))
  )
    throw new Error("Invalid backup cleanup list.");
  for (const name of list) {
    const session = await openBackup(name);
    if (!primary || session === primary)
      throw new Error("Backup partition is not isolated.");
    await session.clearStorageData({ storages: ["cookies"] });
    await session.cookies.flushStore();
    if ((await authCookies(session)).length)
      throw new Error("Backup cookies could not be cleared.");
    store.transaction(() => {
      const current = store.get(names.retired, []);
      if (!Array.isArray(current))
        throw new Error("Invalid backup cleanup list.");
      store.set(
        names.retired,
        current.filter((value) => value !== name),
      );
    });
  }
}

module.exports = {
  promote,
  recover,
  cleanupBackups,
  pendingAcknowledgement,
  acknowledge,
};
