const { createHash } = require("node:crypto");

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
