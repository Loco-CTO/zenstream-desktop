const http = require("node:http");
const https = require("node:https");
const { randomUUID } = require("node:crypto");
const { pipeline } = require("node:stream");

function serverUrl(value) {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Use an HTTP or HTTPS Orchestrator address.");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url;
}

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () =>
      resolve("http://127.0.0.1:" + server.address().port),
    );
  });
}

const windowHeader = "x-zenstream-desktop-window";

async function createGateway(
  upstream,
  webOrigin,
  offline,
  port,
  activeWindowKey,
  development = false,
  allowedRequests = null,
) {
  let origin;
  const upstreamConnections = new Set();
  const track = (connection) => {
    upstreamConnections.add(connection);
    connection.once("close", () => upstreamConnections.delete(connection));
  };
  const disconnect = () => {
    for (const connection of upstreamConnections) connection.destroy();
  };
  const isApi = (pathname) => /^\/(api|socket\.io)(\/|$)/.test(pathname);
  const target = (request) => {
    if (
      !request.url?.startsWith("/") ||
      request.url.startsWith("//") ||
      request.headers.host !== new URL(origin).host ||
      (request.headers.origin && request.headers.origin !== origin) ||
      request.headers["sec-fetch-site"] === "cross-site"
    )
      return null;
    const incoming = new URL(request.url, origin);
    if (incoming.origin !== origin) return null;
    const api = isApi(incoming.pathname);
    if (
      allowedRequests &&
      (!api ||
        incoming.search ||
        !allowedRequests.has(`${request.method} ${incoming.pathname}`))
    )
      return null;
    const key = activeWindowKey?.();
    if (
      api &&
      activeWindowKey &&
      (!key || request.headers[windowHeader] !== key)
    )
      return null;
    const destination = api ? upstream() : new URL(webOrigin());
    if (!destination) return { api };
    const address = new URL(destination.origin);
    address.pathname =
      (api ? destination.pathname.replace(/\/$/, "") : "") + incoming.pathname;
    address.search = incoming.search;
    return { address, api };
  };
  const server = http.createServer((request, response) => {
    const route = target(request);
    if (!route?.address || (route.api && offline())) {
      response.writeHead(route ? 503 : 403, { "Content-Type": "text/plain" });
      response.end(
        route ? "ZenStream is not connected to a server." : "Forbidden",
      );
      return;
    }
    const { address, api } = route;
    const headers = {
      ...request.headers,
      host: api ? address.host : request.headers.host,
    };
    delete headers[windowHeader];
    if (api && headers.origin) headers.origin = address.origin;
    if (api) delete headers.referer;
    if (!api) delete headers.cookie;
    const transport = address.protocol === "https:" ? https : http;
    const forwarded = transport.request(
      address,
      { method: request.method, headers },
      (result) => {
        response.writeHead(result.statusCode, result.headers);
        pipeline(result, response, () => {});
      },
    );
    if (api) track(forwarded);
    forwarded.on("error", () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    response.on("close", () => {
      if (!response.writableEnded) forwarded.destroy();
    });
    pipeline(request, forwarded, () => {});
  });
  server.on("upgrade", (request, socket, head) => {
    const route = target(request);
    const hotReload = development && route?.address?.pathname === "/_next/hmr"
      && request.headers.origin === origin;
    if (!route?.address || (route.api ? offline() : !hotReload)) {
      socket.destroy();
      return;
    }
    const { address } = route;
    const transport = address.protocol === "https:" ? https : http;
    const headers = {
      ...request.headers,
      origin: address.origin,
      host: address.host,
    };
    delete headers[windowHeader];
    const forwarded = transport.request(address, {
      method: request.method,
      headers,
    });
    forwarded.on("upgrade", (response, remote, rest) => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\n");
      for (let index = 0; index < response.rawHeaders.length; index += 2) {
        socket.write(
          response.rawHeaders[index] +
            ": " +
            response.rawHeaders[index + 1] +
            "\r\n",
        );
      }
      socket.write("\r\n");
      if (head.length) remote.write(head);
      if (rest.length) socket.write(rest);
      if (route.api) track(remote);
      remote.on("error", () => socket.destroy());
      socket.on("error", () => remote.destroy());
      remote.pipe(socket).pipe(remote);
    });
    forwarded.on("response", (response) => {
      response.resume();
      socket.destroy();
    });
    forwarded.on("error", () => socket.destroy());
    socket.on("close", () => forwarded.destroy());
    forwarded.end();
  });
  origin = await listen(server, port);
  return {
    origin,
    disconnect,
    close: () => {
      disconnect();
      server.closeAllConnections();
      server.close();
    },
  };
}

/** An isolated, keyed gateway used only for an explicit staged sign-in. */
async function createStagingGateway(upstream) {
  const key = randomUUID();
  const allowed = new Set([
    "POST /api/auth/browser-login",
    "GET /api/auth/me",
    "GET /api/offline/capabilities",
  ]);
  const gateway = await createGateway(
    upstream,
    () => undefined,
    () => false,
    0,
    () => key,
    false,
    allowed,
  );
  return { ...gateway, key };
}

module.exports = {
  createGateway,
  createStagingGateway,
  listen,
  serverUrl,
  windowHeader,
};
