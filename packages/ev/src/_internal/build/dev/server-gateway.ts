import http, {
  type ClientRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  holdDevLoopbackPort,
  resolveClientDevMiddlewareTlsCredentials,
} from "./client-middleware-server.js";

export interface DevServerGateway {
  readonly origin: string;
  readonly upstreamPort: number;
  /** Release the initial upstream reservation immediately before starting the API child. */
  releaseUpstreamPort(): Promise<void>;
  /** Rejects only for an unexpected public listener failure. */
  readonly failure: Promise<never>;
  /** Block admission, drain responses, then end any left after the grace period. */
  suspend(): Promise<void>;
  /** Hold new requests during a runtime metadata update and return 503 if it stalls. */
  holdRequests(): () => void;
  resume(): void;
  /** Fail queued and future requests until a successful resume. */
  fail(error: unknown): void;
  close(): Promise<void>;
}

interface StartDevServerGatewayOptions {
  cwd: string;
  port: number;
  https: false | { key: string; cert: string };
  signal: AbortSignal;
  drainTimeoutMs?: number;
}

interface GatewayRequest {
  forward(): void;
  unavailable(error: unknown): void;
  cancel(): void;
}

const DRAIN_TIMEOUT_MS = 10_000;
const HOLD_TIMEOUT_MS = 10_000;

function createUpstreamHttpHeaders(
  headers: IncomingMessage["headers"],
): IncomingMessage["headers"] {
  const forwarded: IncomingMessage["headers"] = {};
  const connectionTokens = new Set<string>();
  const rawConnection = headers.connection;
  if (typeof rawConnection === "string") {
    for (const token of rawConnection.split(",")) {
      const normalized = token.trim().toLowerCase();
      if (normalized) connectionTokens.add(normalized);
    }
  }
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (
      lower === "connection" ||
      lower === "keep-alive" ||
      connectionTokens.has(lower)
    ) {
      continue;
    }
    forwarded[key] = value;
  }
  return forwarded;
}

function formatRawHttpResponseHead(
  upstream: IncomingMessage,
  fallbackStatusCode: number,
  fallbackStatusMessage: string,
): string {
  const version = upstream.httpVersion || "1.1";
  const statusCode = upstream.statusCode ?? fallbackStatusCode;
  const statusMessage =
    upstream.statusMessage ||
    http.STATUS_CODES[statusCode] ||
    fallbackStatusMessage;
  let raw = `HTTP/${version} ${statusCode} ${statusMessage}\r\n`;
  for (let i = 0; i < upstream.rawHeaders.length; i += 2) {
    raw += `${upstream.rawHeaders[i]}: ${upstream.rawHeaders[i + 1]}\r\n`;
  }
  raw += "\r\n";
  return raw;
}

/** Keep one API listener across child replacements, without replaying requests. */
export async function startDevServerGateway(
  options: StartDevServerGatewayOptions,
): Promise<DevServerGateway> {
  options.signal.throwIfAborted();
  const drainTimeoutMs = options.drainTimeoutMs ?? DRAIN_TIMEOUT_MS;
  const tls = await resolveClientDevMiddlewareTlsCredentials(
    options.cwd,
    options.https,
  );
  options.signal.throwIfAborted();

  let state: "suspended" | "holding" | "ready" | "failed" | "closed" =
    "suspended";
  let holdTimer: NodeJS.Timeout | undefined;
  let unavailableReason: unknown;
  let upstreamPort = 0;
  let releaseUpstreamPort: (() => Promise<void>) | undefined;
  let closePromise: Promise<void> | undefined;
  const pending = new Set<GatewayRequest>();
  const active = new Set<GatewayRequest>();
  const tunnels = new Set<GatewayRequest>();
  let drain:
    | {
        promise: Promise<void>;
        settle(error?: Error): void;
        timer: NodeJS.Timeout;
      }
    | undefined;
  const sockets = new Set<Socket>();
  let upstreamAgent: http.Agent | https.Agent | undefined;
  let rejectFailure!: (error: unknown) => void;
  const failure = new Promise<never>((_resolve, reject) => {
    rejectFailure = reject;
  });
  void failure.catch(() => {});

  const getUpstreamAgent = (): http.Agent | https.Agent => {
    if (!upstreamAgent) {
      upstreamAgent = tls
        ? new https.Agent({
            keepAlive: true,
            maxSockets: 64,
            maxFreeSockets: 16,
            keepAliveMsecs: 1_000,
          })
        : new http.Agent({
            keepAlive: true,
            maxSockets: 64,
            maxFreeSockets: 16,
            keepAliveMsecs: 1_000,
          });
    }
    return upstreamAgent;
  };

  const resetUpstreamAgent = () => {
    if (!upstreamAgent) return;
    upstreamAgent.destroy();
    upstreamAgent = undefined;
  };

  const settleDrain = (error?: Error) => {
    if (!drain) return;
    clearTimeout(drain.timer);
    if (!error) resetUpstreamAgent();
    drain.settle(error);
    drain = undefined;
  };

  const listener = (request: IncomingMessage, response: ServerResponse) => {
    let settled = false;
    let proxyRequest: ClientRequest | undefined;
    let proxyResponse: IncomingMessage | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      pending.delete(exchange);
      active.delete(exchange);
      request.off("aborted", cancel);
      request.off("error", cancel);
      response.off("close", cancel);
      response.off("error", cancel);
      if (active.size === 0) settleDrain();
    };
    const destroyProxy = () => {
      proxyRequest?.destroy();
      proxyResponse?.destroy();
    };
    const cancel = () => {
      if (settled) return;
      request.unpipe(proxyRequest);
      destroyProxy();
      response.destroy();
      finish();
    };
    const unavailable = (error: unknown) => {
      if (settled) return;
      if (response.headersSent) {
        response.destroy();
      } else {
        response.writeHead(503, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          connection: "close",
        });
        response.end(
          `[evjs] Development API server unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      request.resume();
      finish();
      destroyProxy();
    };
    const exchange: GatewayRequest = {
      cancel,
      unavailable,
      forward() {
        if (settled) return;
        pending.delete(exchange);
        active.add(exchange);
        const send = tls ? https.request : http.request;
        proxyRequest = send(
          {
            hostname: "127.0.0.1",
            port: upstreamPort,
            method: request.method,
            path: request.url,
            headers: createUpstreamHttpHeaders(request.headers),
            agent: getUpstreamAgent(),
            ...(tls ? { rejectUnauthorized: false } : {}),
          },
          (upstream) => {
            proxyResponse = upstream;
            if (settled) {
              upstream.destroy();
              return;
            }
            response.writeHead(
              upstream.statusCode ?? 502,
              upstream.statusMessage,
              upstream.rawHeaders,
            );
            upstream.once("end", finish);
            upstream.once("error", unavailable);
            upstream.once("aborted", () => {
              unavailable(new Error("The API response ended prematurely."));
            });
            upstream.pipe(response);
          },
        );
        proxyRequest.once("error", unavailable);
        // IncomingMessage stays paused while queued. Transfer its body once,
        // preserving backpressure; never retry a request accepted by the child.
        request.pipe(proxyRequest);
      },
    };
    request.once("aborted", cancel);
    request.once("error", cancel);
    response.once("close", cancel);
    response.once("error", cancel);
    if (state === "ready") exchange.forward();
    else if (state === "failed") unavailable(unavailableReason);
    else if (state === "closed") cancel();
    else pending.add(exchange);
  };

  const server = tls
    ? https.createServer(tls, listener)
    : http.createServer(listener);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  if (tls) {
    server.on("secureConnection", (socket: Socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
  }
  server.on(
    "upgrade",
    (request: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
      let settled = false;
      let responseStarted = false;
      let proxyRequest: ClientRequest | undefined;
      let proxyResponse: IncomingMessage | undefined;
      let upstreamSocket: Duplex | undefined;

      const finish = () => {
        if (settled) return;
        settled = true;
        pending.delete(exchange);
        active.delete(exchange);
        tunnels.delete(exchange);
        clientSocket.off("close", cancel);
        clientSocket.off("error", cancel);
        upstreamSocket?.off("close", cancel);
        upstreamSocket?.off("error", cancel);
        if (active.size === 0) settleDrain();
      };

      const destroyProxy = () => {
        proxyRequest?.destroy();
        proxyResponse?.destroy();
        upstreamSocket?.destroy();
      };

      const cancel = () => {
        if (settled) return;
        if (upstreamSocket) {
          clientSocket.unpipe(upstreamSocket);
          upstreamSocket.unpipe(clientSocket);
        }
        destroyProxy();
        clientSocket.destroy();
        finish();
      };

      const unavailable = (error: unknown) => {
        if (settled) return;
        if (
          responseStarted ||
          clientSocket.destroyed ||
          !clientSocket.writable
        ) {
          clientSocket.destroy();
        } else {
          responseStarted = true;
          const body = `[evjs] Development API server unavailable: ${error instanceof Error ? error.message : String(error)}`;
          const bodyLength = Buffer.byteLength(body);
          clientSocket.end(
            `HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: ${bodyLength}\r\n\r\n${body}`,
            () => {
              if (!clientSocket.destroyed) clientSocket.destroy();
            },
          );
        }
        finish();
        destroyProxy();
      };

      const exchange: GatewayRequest = {
        cancel,
        unavailable,
        forward() {
          if (settled) return;
          pending.delete(exchange);
          active.add(exchange);
          const send = tls ? https.request : http.request;
          proxyRequest = send({
            hostname: "127.0.0.1",
            port: upstreamPort,
            method: request.method,
            path: request.url,
            headers: request.headers,
            agent: false,
            ...(tls ? { rejectUnauthorized: false } : {}),
          });
          proxyRequest.once("error", unavailable);
          proxyRequest.once(
            "upgrade",
            (upstream, socket, upstreamHead: Buffer) => {
              upstreamSocket = socket;
              if (settled || state === "suspended" || state === "closed") {
                cancel();
                return;
              }
              active.delete(exchange);
              tunnels.add(exchange);
              if (active.size === 0) settleDrain();

              responseStarted = true;
              clientSocket.write(
                formatRawHttpResponseHead(upstream, 101, "Switching Protocols"),
              );
              if (upstreamHead.length > 0) clientSocket.write(upstreamHead);
              if (head.length > 0) socket.write(head);

              socket.once("close", cancel);
              socket.once("error", cancel);
              clientSocket.pipe(socket);
              socket.pipe(clientSocket);
              clientSocket.resume();
            },
          );
          proxyRequest.once("response", (upstream) => {
            proxyResponse = upstream;
            if (settled) {
              upstream.destroy();
              return;
            }
            responseStarted = true;
            clientSocket.write(
              formatRawHttpResponseHead(upstream, 502, "Bad Gateway"),
            );
            upstream.once("end", () => {
              clientSocket.end(() => {
                if (!clientSocket.destroyed) clientSocket.destroy();
              });
              finish();
            });
            upstream.once("error", unavailable);
            upstream.once("aborted", () => {
              unavailable(new Error("The API upgrade ended prematurely."));
            });
            upstream.pipe(clientSocket);
          });
          proxyRequest.end();
        },
      };

      clientSocket.once("close", cancel);
      clientSocket.once("error", cancel);
      if (state === "ready") {
        exchange.forward();
      } else if (state === "failed") {
        unavailable(unavailableReason);
      } else if (state === "closed") {
        cancel();
      } else {
        clientSocket.pause();
        pending.add(exchange);
      }
    },
  );
  const clearHold = () => {
    clearTimeout(holdTimer);
    holdTimer = undefined;
  };
  const rejectRequests = (error: unknown) => {
    state = "failed";
    unavailableReason = error;
    for (const exchange of pending) exchange.unavailable(error);
  };
  const fail = (error: unknown) => {
    if (state === "closed") return;
    clearHold();
    rejectRequests(error);
  };
  const resume = () => {
    if (state === "closed" || holdTimer) return;
    state = "ready";
    unavailableReason = undefined;
    for (const exchange of pending) exchange.forward();
  };
  const unexpected = (error: unknown) => {
    if (state === "closed") return;
    fail(error);
    rejectFailure(error);
  };
  server.on("error", unexpected);
  server.on("close", () => {
    unexpected(
      new Error("[evjs] Development API gateway closed unexpectedly."),
    );
  });

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    clearHold();
    state = "closed";
    options.signal.removeEventListener("abort", onAbort);
    settleDrain(
      new Error("[evjs] Development API gateway closed while draining."),
    );
    for (const exchange of pending) exchange.cancel();
    for (const exchange of active) exchange.cancel();
    for (const tunnel of tunnels) tunnel.cancel();
    resetUpstreamAgent();
    closePromise = new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (
          error &&
          (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
        )
          reject(error);
        else resolve();
      });
      for (const socket of sockets) socket.destroy();
    }).finally(() => releaseUpstreamPort?.());
    return closePromise;
  };
  const onAbort = () => {
    void close().catch(rejectFailure);
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port, "0.0.0.0", () => {
        server.off("error", reject);
        resolve();
      });
    });
    options.signal.throwIfAborted();
    // The bundler probes for its own private listener before the API child binds.
    ({ port: upstreamPort, release: releaseUpstreamPort } =
      await holdDevLoopbackPort());
    options.signal.addEventListener("abort", onAbort, { once: true });
    options.signal.throwIfAborted();
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("[evjs] Development API gateway has no TCP address.");
    }
    return {
      origin: `${tls ? "https" : "http"}://localhost:${address.port}`,
      upstreamPort,
      releaseUpstreamPort,
      failure,
      fail,
      close,
      resume,
      holdRequests() {
        if (state !== "ready") return () => {};
        state = "holding";
        const timer = setTimeout(() => {
          // A late publication can still succeed. Serve 503 until its metadata is ready.
          rejectRequests(
            new Error(
              `SPA route update timed out after ${HOLD_TIMEOUT_MS} ms.`,
            ),
          );
        }, HOLD_TIMEOUT_MS).unref();
        holdTimer = timer;
        return () => {
          if (holdTimer !== timer) return;
          clearHold();
          resume();
        };
      },
      suspend() {
        if (state === "closed") {
          return Promise.reject(
            new Error("[evjs] Development API gateway is closed."),
          );
        }
        clearHold();
        state = "suspended";
        for (const tunnel of tunnels) tunnel.cancel();
        if (active.size === 0) {
          resetUpstreamAgent();
          return Promise.resolve();
        }
        if (!drain) {
          let settle!: (error?: Error) => void;
          const promise = new Promise<void>((resolve, reject) => {
            settle = (error) => (error ? reject(error) : resolve());
          });
          // SSE and other long responses must not prevent source updates.
          const timer = setTimeout(() => {
            for (const exchange of active) exchange.cancel();
          }, drainTimeoutMs).unref();
          drain = { promise, settle, timer };
        }
        return drain.promise;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
