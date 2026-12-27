const { createHash, randomBytes, randomUUID } = require("node:crypto");

function transferScope(store, upstream, serverId, accountId) {
  const scope = JSON.stringify([serverId, accountId, upstream]);
  const legacy = JSON.stringify([serverId, accountId]);
  if (store.get("scope-owner:" + legacy, null) !== upstream) return scope;
  if (store.list(scope).length || store.get("sync:" + scope, null))
    throw new Error("Multiple local download profiles require review.");
  return legacy;
}

function cursorFor(store, scope, deviceId) {
  const state = store.get("sync:" + scope, null);
  if (!state) return { deviceId, sequence: 0, acknowledgedOperationId: null };
  if (!Array.isArray(state.pending) || state.pending.length ||
      typeof state.deviceId !== "string" || !Number.isSafeInteger(state.sequence))
    throw new Error("Reconnect and let saved playback changes synchronize first.");
  return {
    deviceId: state.deviceId,
    sequence: state.sequence,
    acknowledgedOperationId: state.continuity?.sequence === state.sequence
      ? state.continuity.operationId : null,
  };
}

function sameCursor(a, b) {
  return a?.deviceId === b?.deviceId && a?.sequence === b?.sequence &&
    a?.acknowledgedOperationId === b?.acknowledgedOperationId;
}

function inventory(store, sourceScope, destinationScope) {
  const entries = store.list(sourceScope);
  const destination = new Map(store.list(destinationScope).map((item) => [item.itemId, item]));
  if (entries.some((entry) => entry.status !== "saved") ||
      [...destination.values()].some((entry) => entry.status !== "saved"))
    throw new Error("Finish or cancel incomplete downloads before staging the transfer.");
  return entries.map(({ itemId, id }) => {
    const existing = destination.get(itemId);
    return {
      itemId, sourceId: id, destinationId: existing?.id ?? null,
      choice: existing ? "keep-destination" : "move",
    };
  }).sort((a, b) => a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0);
}

function planDigest(journal) {
  const { id, serverId, sourceAccountId, destinationAccountId, deviceId,
    sourceCursor, destinationCursor, downloads } = journal;
  return createHash("sha256").update(JSON.stringify({
    id, serverId, sourceAccountId, destinationAccountId, deviceId,
    sourceCursor, destinationCursor, downloads,
  })).digest("hex");
}

class DesktopAccountTransfer {
  constructor(downloads) {
    this.downloads = downloads;
    this.store = downloads.store;
    this.key = "account-transfer-stage:" + downloads.upstream.href;
  }

  stagedScope(scope) {
    const stage = this.store.get(this.key, null);
    return !!stage && (stage.sourceScope === scope || stage.destinationScope === scope);
  }

  hasStage() {
    return !!this.store.get(this.key, null);
  }

  async api(path, body) {
    const inner = this.downloads;
    const response = await inner.fetch("/api/account/consolidation-preparations" + path, {
      method: body ? "POST" : "GET",
      signal: AbortSignal.timeout(10000),
      headers: { Accept: "application/json", "Content-Type": "application/json", Origin: inner.upstream.origin },
      body: body ? JSON.stringify(body) : undefined,
    });
    return response.json();
  }

  async stage(id) {
    const inner = this.downloads;
    const profile = inner.profile;
    this.requireCurrent(profile);
    if (!/^[a-f0-9-]{36}$/i.test(id ?? "")) throw new Error("Invalid transfer operation.");
    const { preparations } = await this.api("");
    this.requireCurrent(profile);
    const prep = preparations?.find((entry) => entry.operationId === id);
    if (prep?.state !== "preparing" || prep.serverInstanceId !== profile.serverId ||
        ![prep.sourceAccountId, prep.destinationAccountId].includes(profile.accountId))
      throw new Error("The current account has no active preparation for this transfer.");
    const fromSource = prep.sourceAccountId === profile.accountId;
    const deviceId = this.store.installationDeviceId(inner.upstream.href);
    let journal = this.store.get(this.key, null);
    if (!journal) {
      if (!fromSource) throw new Error("Stage this installation while signed in as the source account first.");
      const sourceScope = transferScope(this.store, inner.upstream.href, profile.serverId, prep.sourceAccountId);
      const destinationScope = transferScope(this.store, inner.upstream.href, profile.serverId, prep.destinationAccountId);
      journal = {
        id, upstream: inner.upstream.href, serverId: profile.serverId, deviceId,
        sourceAccountId: prep.sourceAccountId, destinationAccountId: prep.destinationAccountId,
        sourceScope, destinationScope, stageId: randomUUID(), stageSecret: randomBytes(32).toString("hex"),
        sourceCursor: cursorFor(this.store, sourceScope, deviceId),
        destinationCursor: cursorFor(this.store, destinationScope, deviceId),
        downloads: inventory(this.store, sourceScope, destinationScope),
      };
      journal.inventoryDigest = planDigest(journal);
      this.store.set(this.key, journal);
    }
    if (journal.id !== id || journal.deviceId !== deviceId ||
        journal.serverId !== profile.serverId || journal.sourceAccountId !== prep.sourceAccountId ||
        journal.destinationAccountId !== prep.destinationAccountId ||
        profile.scope !== (fromSource ? journal.sourceScope : journal.destinationScope) ||
        planDigest(journal) !== journal.inventoryDigest)
      throw new Error("A different local account transfer is awaiting resolution.");
    const cursor = fromSource ? journal.sourceCursor : journal.destinationCursor;
    if (!sameCursor(cursor, cursorFor(this.store, profile.scope, deviceId)))
      throw new Error("The synchronized cursor changed after staging.");
    const collisions = Object.fromEntries(journal.downloads.filter((item) => item.destinationId)
      .map(({ itemId, choice }) => [itemId, choice]));
    const staged = await this.api("/" + id + "/stage", {
      version: 1, serverInstanceId: profile.serverId, deviceId, syncDeviceId: cursor.deviceId,
      sequence: cursor.sequence, acknowledgedOperationId: cursor.acknowledgedOperationId,
      stageId: journal.stageId, stageSecret: journal.stageSecret,
      inventoryDigest: journal.inventoryDigest, collisions,
    });
    if (staged?.version !== 1 || staged.state !== "staged" || staged.stageId !== journal.stageId)
      throw new Error("The server did not confirm this installation was staged.");
    return { state: staged.state };
  }

  requireCurrent(profile) {
    const inner = this.downloads;
    if (!profile || !inner.authenticated || inner.profile !== profile || inner.offline ||
        inner.handoverPending || inner.stopped || inner.moving || inner.running || inner.preparing ||
        inner.syncController)
      throw new Error("Sign in online and wait for this installation to finish synchronizing.");
  }

  async recover() {
    if (this.recovering) return;
    const journal = this.store.get(this.key, null);
    const profile = this.downloads.profile;
    if (!journal || !profile || profile.serverId !== journal.serverId || this.downloads.offline ||
        !this.downloads.authenticated || this.downloads.handoverPending) return;
    if (![journal.sourceAccountId, journal.destinationAccountId].includes(profile.accountId)) return;
    this.recovering = true;
    try {
      if (profile.accountId === journal.sourceAccountId) {
        const { preparations } = await this.api("");
        const terminal = preparations?.find((entry) => entry.operationId === journal.id &&
          entry.serverInstanceId === journal.serverId && ["expired", "cancelled"].includes(entry.state));
        if (terminal && this.downloads.profile === profile) this.store.set(this.key, null);
        return;
      }
      const { id, stageId, stageSecret, deviceId, serverId } = journal;
      const result = await this.api("/" + id + "/recover-device", {
        version: 1, serverInstanceId: serverId, stageId, stageSecret, deviceId,
      });
      if (this.downloads.profile !== profile || result?.version !== 1 ||
          result.operationId !== id || result.serverInstanceId !== serverId ||
          result.destinationAccountId !== profile.accountId || result.stageId !== stageId ||
          result.deviceId !== deviceId) return;
      if (["expired", "cancelled"].includes(result.state)) {
        this.store.set(this.key, null);
        return;
      }
      if (result.state !== "committed" || result.sourceAccountId !== journal.sourceAccountId ||
          result.inventoryDigest !== journal.inventoryDigest || planDigest(journal) !== journal.inventoryDigest ||
          !sameCursor(result.sourceCursor, journal.sourceCursor) ||
          !sameCursor(result.destinationCursor, journal.destinationCursor) ||
          !sameCursor(cursorFor(this.store, profile.scope, deviceId), journal.destinationCursor)) return;
      if (!this.store.get("account-transfer:" + id, null) &&
          JSON.stringify(inventory(this.store, journal.sourceScope, journal.destinationScope)) !==
           JSON.stringify(journal.downloads)) return;
      const originalCursor = this.store.get("sync:" + journal.sourceScope, null) ? journal.sourceCursor : null;
      await this.downloads.recoverAccountTransfer({ ...journal, sourceCursor: originalCursor });
      this.store.set(this.key, null);
    } finally {
      this.recovering = false;
    }
  }
}

module.exports = { DesktopAccountTransfer };
