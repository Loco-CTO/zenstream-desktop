// Orchestrates an explicit sign-in. The caller must serialize logout and server
// changes and implement synchronous quarantine across API requests and media.
async function signInHandover({
  store,
  upstream,
  origin,
  primary,
  openBackup,
  stageLogin,
  assertCurrent,
  assertAcknowledgement,
  enterQuarantine,
  synchronizeProfile,
  leaveQuarantine,
  promote,
  recover,
  acknowledge,
  cleanupBackups,
}) {
  const expectedProfile = store.get("profile:" + upstream, null);
  const stage = await stageLogin();
  let quarantined = false;
  let committed = false;
  try {
    assertCurrent();
    // This function must both block new requests and terminate in-flight ones
    // synchronously before any primary cookie may be changed.
    quarantined = true;
    enterQuarantine();
    const result = await promote({
      store,
      upstream,
      origin,
      primary,
      stage,
      expectedProfile,
      openBackup,
    });
    committed = true;
    synchronizeProfile();
    let acknowledged = false;
    const { cookies: _cookieMetadata, ...publicAcknowledgement } =
      result.acknowledgement;
    return {
      login: stage.login,
      acknowledgement: publicAcknowledgement,
      acknowledge: async (received) => {
        if (acknowledged)
          throw new Error("Account handover was already acknowledged.");
        assertAcknowledgement(received, publicAcknowledgement);
        await acknowledge(store, upstream, result.acknowledgement, primary);
        leaveQuarantine();
        quarantined = false;
        acknowledged = true;
        // Backup cleanup is durable and retried separately.
        await cleanupBackups({ store, upstream, primary, openBackup }).catch(
          () => {},
        );
      },
    };
  } catch (error) {
    if (quarantined && !committed) {
      try {
        await recover({ store, upstream, origin, primary, openBackup });
        synchronizeProfile();
        leaveQuarantine();
        quarantined = false;
      } catch {
        // Remain quarantined. Startup recovery must complete before enabling
        // the renderer or allowing a different sign-in/logout.
      }
    }
    throw error;
  } finally {
    await stage.dispose().catch(() => {});
  }
}

module.exports = { signInHandover };
