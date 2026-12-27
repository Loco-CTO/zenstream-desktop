// Authenticate in an isolated Electron session. Promotion to the renderer's
// persistent partition is deliberately separate and must be crash-recoverable.
async function stageAuthentication({ session, origin, windowHeader, windowKey, credentials, signal }) {
  if (!session || typeof session.fetch !== "function" ||
      typeof session.clearStorageData !== "function")
    throw new Error("An isolated authentication session is required.");
  const address = new URL(origin);
  if (address.protocol !== "http:" || address.hostname !== "127.0.0.1" ||
      address.pathname !== "/" || address.search || address.hash ||
      !windowHeader || !windowKey)
    throw new Error("Invalid authentication gateway.");
  const headers = {
    accept: "application/json",
    [windowHeader]: windowKey,
  };
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    await session.clearStorageData();
    disposed = true;
  };
  const request = async (path, options = {}) => {
    const response = await session.fetch(new URL(path, address).href, {
      ...options,
      headers: { ...headers, ...options.headers },
      credentials: "include",
      redirect: "error",
      signal,
    });
    if (!response.ok) throw new Error(`Staged authentication failed (${response.status}).`);
    return response.json();
  };
  try {
    const login = await request("/api/auth/browser-login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-zenstream-auth-flow": "refresh-v1" },
      body: JSON.stringify({ ...credentials, authFlow: "refresh-v1" }),
    });
    const account = login?.user?.id;
    if (typeof account !== "string" || !account)
      throw new Error("Incomplete staged authentication response.");
    const identity = await request("/api/auth/me");
    if (identity?.user?.id !== account)
      throw new Error("Staged account identity did not match.");
    const capabilities = await request("/api/offline/capabilities");
    if (typeof capabilities?.enabled !== "boolean" || (capabilities.enabled &&
        (typeof capabilities.serverInstanceId !== "string" || !capabilities.serverInstanceId))
    )
      throw new Error("Incomplete staged server identity.");
    return { login, identity, capabilities, session, dispose };
  } catch (error) {
    try { await dispose(); } catch { /* Preserve the authentication failure. */ }
    throw error;
  }
}

module.exports = { stageAuthentication };
