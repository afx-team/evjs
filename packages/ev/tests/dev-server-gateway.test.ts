import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import { text } from "node:stream/consumers";
import { serve } from "@evjs/server/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDevServerGateway } from "../src/_internal/build/dev/server-gateway.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function setup(
  fetch: Parameters<typeof serve>[0]["fetch"],
  {
    https,
    ...options
  }: {
    port?: number;
    drainTimeoutMs?: number;
    https?: { key: string; cert: string };
  } = {},
) {
  const abort = new AbortController();
  const gateway = await startDevServerGateway({
    port: 0,
    tls: https,
    signal: abort.signal,
    ...options,
  });
  await gateway.releaseUpstreamPort();
  const child = serve(
    { fetch },
    {
      host: "127.0.0.1",
      port: gateway.upstreamPort,
      https,
    },
  );
  if (!child.listening) await once(child, "listening");
  cleanups.push(async () => {
    abort.abort();
    await gateway.close();
    if ("closeAllConnections" in child) child.closeAllConnections();
    await new Promise<void>((resolve) => child.close(() => resolve()));
  });
  return { gateway, abort };
}
const delay = () => new Promise((resolve) => setTimeout(resolve, 30));

describe("development API server gateway", () => {
  it.each([
    "handoff",
    "close",
    "abort",
  ] as const)("reserves the API child's loopback port until %s", async (action) => {
    const abort = new AbortController();
    const gateway = await startDevServerGateway({
      port: 0,
      signal: abort.signal,
    });
    const upstream = net.createServer();
    cleanups.push(async () => {
      await gateway.close();
      if (upstream.listening) {
        upstream.close();
        await once(upstream, "close");
      }
    });
    const bind = async () => {
      upstream.listen(gateway.upstreamPort, "127.0.0.1");
      await once(upstream, "listening");
    };

    await expect(bind()).rejects.toMatchObject({ code: "EADDRINUSE" });
    if (action === "abort") {
      abort.abort();
      await vi.waitFor(bind);
    } else {
      if (action === "handoff") await gateway.releaseUpstreamPort();
      else await gateway.close();
      await bind();
    }
  });

  it("keeps new requests held until a runtime update releases them", async () => {
    let runtime = "before";
    const { gateway } = await setup(() => new Response(runtime));
    gateway.resume();
    const obsoleteRelease = gateway.holdRequests();
    await gateway.suspend();
    gateway.resume();
    const release = gateway.holdRequests();
    const response = fetch(gateway.origin).then((result) => result.text());
    obsoleteRelease();
    gateway.resume();
    await delay();
    runtime = "after";
    release();
    await expect(response).resolves.toBe("after");
  });

  it("returns a diagnostic 503 for held and new requests until the route update succeeds", async () => {
    const handled = vi.fn(() => new Response("updated"));
    const { gateway } = await setup(handled);
    gateway.resume();
    let release: () => void;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      release = gateway.holdRequests();
      const write = http.request(gateway.origin, {
        method: "POST",
        headers: { expect: "100-continue" },
      });
      const arrived = once(write, "continue");
      const reply = once(write, "response");
      write.end("queued");
      // The gateway has parsed the request and queued it before the deadline.
      await arrived;
      vi.advanceTimersByTime(10_000);
      const [failed] = await reply;
      expect(failed.statusCode).toBe(503);
      await expect(text(failed)).resolves.toContain(
        "SPA route update timed out",
      );
    } finally {
      vi.useRealTimers();
    }
    gateway.resume();
    const subsequent = await fetch(gateway.origin);
    expect(subsequent.status).toBe(503);
    await expect(subsequent.text()).resolves.toContain(
      "SPA route update timed out",
    );
    expect(handled).not.toHaveBeenCalled();
    release();
    const recovered = await fetch(gateway.origin);
    await expect(recovered.text()).resolves.toBe("updated");
    expect(handled).toHaveBeenCalledOnce();
  });

  it("drains a response that completes during the grace period", async () => {
    let release: (() => void) | undefined;
    const { gateway } = await setup(
      () =>
        new Promise((resolve) => {
          release = () => resolve(new Response("finished"));
        }),
    );
    gateway.resume();
    const request = fetch(gateway.origin).then((response) => response.text());
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const drain = gateway.suspend();
    release?.();
    await expect(request).resolves.toBe("finished");
    await expect(drain).resolves.toBeUndefined();
  });

  it("drains an admitted POST and rejects late POSTs when ending a Session", async () => {
    const started = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const handler = vi.fn(async (request: Request) => {
      const body = await request.text();
      started.resolve(body);
      await release.promise;
      return new Response(body);
    });
    const { gateway } = await setup(handler);
    gateway.resume();
    const post = (body: string) =>
      fetch(gateway.origin, {
        method: "POST",
        body,
        signal: AbortSignal.timeout(2_000),
      });
    const admitted = post("old");
    void admitted.catch(() => {});
    try {
      await expect(started.promise).resolves.toBe("old");
      const drain = gateway.suspend(new Error("Changing Session"));
      const late = await post("late");
      expect(late.status).toBe(503);
      expect(await late.text()).toContain("Changing Session");
      release.resolve();
      expect(await (await admitted).text()).toBe("old");
      await drain;
      gateway.resume();
      expect(await (await post("new")).text()).toBe("new");
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
    }
  });

  it("ends long responses after the grace period without replaying POSTs or releasing queued requests", async () => {
    let release: (() => void) | undefined;
    const writes: string[] = [];
    const { gateway } = await setup(
      async (request) => {
        if (new URL(request.url).pathname === "/events") {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("data: old\n\n"));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        const body = await request.text();
        writes.push(body);
        if (body === "old") {
          return new Promise((resolve) => {
            release = () => resolve(new Response("committed"));
          });
        }
        return new Response("new");
      },
      { drainTimeoutMs: 120 },
    );
    gateway.resume();
    const oldWrite = fetch(gateway.origin, {
      method: "POST",
      body: "old",
    }).then((response) => response.text());
    void oldWrite.catch(() => {});
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const events = await fetch(`${gateway.origin}/events`);
    const reader = events.body?.getReader();
    expect((await reader?.read())?.value).toBeDefined();
    const nextEvent = reader?.read();
    void nextEvent?.catch(() => {});
    const drain = gateway.suspend();
    const queuedWrite = fetch(gateway.origin, {
      method: "POST",
      body: "queued",
    }).then((response) => response.text());
    void queuedWrite.catch(() => {});
    try {
      await delay();
      expect(writes).toEqual(["old"]);
      await expect(drain).resolves.toBeUndefined();
      await expect(oldWrite).rejects.toBeInstanceOf(Error);
      await expect(nextEvent).rejects.toBeInstanceOf(Error);
      expect(writes).toEqual(["old"]);
      gateway.resume();
      await expect(queuedWrite).resolves.toBe("new");
      expect(writes).toEqual(["old", "queued"]);
    } finally {
      release?.();
    }
  });

  it("fails waiting requests with diagnostics and recovers without replaying them", async () => {
    const handled = vi.fn(
      async (request: Request) => new Response(await request.text()),
    );
    const { gateway } = await setup(handled);
    gateway.resume();
    const release = gateway.holdRequests();
    const waiting = fetch(gateway.origin, {
      method: "POST",
      body: "failed write",
    });
    await delay();
    expect(handled).not.toHaveBeenCalled();
    gateway.fail(new Error("bootstrap failed"));
    release();
    const failed = await waiting;
    expect(failed.status).toBe(503);
    await expect(failed.text()).resolves.toContain("bootstrap failed");
    expect((await fetch(gateway.origin)).status).toBe(503);
    gateway.resume();
    const recovered = await fetch(gateway.origin, {
      method: "POST",
      body: "recovered",
    });
    expect(recovered.status).toBe(200);
    await expect(recovered.text()).resolves.toBe("recovered");
    expect(handled).toHaveBeenCalledOnce();
  });

  it.each([
    "cancel",
    "close",
    "abort",
  ])("%s releases waiting and active requests", async (action) => {
    const started = vi.fn(() => new Promise<Response>(() => {}));
    const { gateway, abort } = await setup(started);
    const cancellation = new AbortController();
    const cancelled = fetch(gateway.origin, { signal: cancellation.signal });
    void cancelled.catch(() => {});
    await delay();
    cancellation.abort();
    await expect(cancelled).rejects.toBeInstanceOf(Error);
    await delay();
    gateway.resume();
    const client = new AbortController();
    const active = fetch(gateway.origin, { signal: client.signal });
    void active.catch(() => {});
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    const drain = gateway.suspend();
    void drain.catch(() => {});
    const waitingClient = new AbortController();
    const queued = fetch(gateway.origin, { signal: waitingClient.signal });
    void queued.catch(() => {});
    await delay();
    if (action === "cancel") {
      client.abort();
      waitingClient.abort();
    } else if (action === "abort") abort.abort();
    else await gateway.close();
    await Promise.all([
      expect(active).rejects.toBeInstanceOf(Error),
      expect(queued).rejects.toBeInstanceOf(Error),
      action === "cancel"
        ? expect(drain).resolves.toBeUndefined()
        : expect(drain).rejects.toThrow("closed while draining"),
    ]);
    await gateway.close();
    expect(started).toHaveBeenCalledOnce();
    await setup(() => new Response(), { port: +new URL(gateway.origin).port });
  });

  it("preserves HTTPS scheme and public Host in the actual Node fetch runtime", async () => {
    const { gateway } = await setup((request) => new Response(request.url), {
      https: TEST_TLS,
    });
    gateway.resume();
    const result = await new Promise<string>((resolve, reject) => {
      const request = https.get(
        `${gateway.origin}/path?query=1`,
        {
          headers: { host: "mobile.example:8443" },
          rejectUnauthorized: false,
        },
        (response) => {
          let body = "";
          response.on("data", (chunk) => (body += chunk));
          response.once("end", () => resolve(body));
          response.once("error", reject);
        },
      );
      request.once("error", reject);
    });
    expect(result).toBe("https://mobile.example:8443/path?query=1");
  });

  it("reuses upstream keep-alive connections and resets the pool across suspend/resume", async () => {
    const abort = new AbortController();
    const gateway = await startDevServerGateway({
      port: 0,
      signal: abort.signal,
    });
    let connectionCount = 0;
    const upstream = http.createServer((_req, res) => {
      res.end("ok");
    });
    upstream.on("connection", () => {
      connectionCount += 1;
    });
    await gateway.releaseUpstreamPort();
    await new Promise<void>((resolve) =>
      upstream.listen(gateway.upstreamPort, "127.0.0.1", () => resolve()),
    );
    cleanups.push(async () => {
      abort.abort();
      await gateway.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    });

    gateway.resume();
    for (let i = 0; i < 4; i += 1) {
      const response = await fetch(gateway.origin);
      expect(await response.text()).toBe("ok");
    }
    expect(connectionCount).toBe(1);

    await gateway.suspend();
    gateway.resume();
    const afterResume = await fetch(gateway.origin);
    expect(await afterResume.text()).toBe("ok");
    expect(connectionCount).toBe(2);
  });

  it("forwards HTTP WebSocket upgrades bidirectionally and tears down tunnels on suspend", async () => {
    const abort = new AbortController();
    const gateway = await startDevServerGateway({
      port: 0,
      signal: abort.signal,
      drainTimeoutMs: 5_000,
    });
    const upstreamSockets = new Set<Duplex>();
    const upstream = http.createServer((_req, res) => {
      res.writeHead(426).end("upgrade required");
    });
    let releaseHold: (() => void) | undefined;
    upstream.on("upgrade", (req, socket: Duplex, head: Buffer) => {
      upstreamSockets.add(socket);
      socket.once("close", () => upstreamSockets.delete(socket));
      socket.once("end", () => socket.end());
      if (req.url === "/reject") {
        socket.end(
          "HTTP/1.1 401 Unauthorized\r\nContent-Length: 6\r\nConnection: close\r\n\r\ndenied",
          () => socket.destroy(),
        );
        return;
      }
      // The gateway has forwarded this handshake when the route update starts.
      releaseHold = gateway.holdRequests();
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Echo-Path: " +
          (req.url ?? "/") +
          "\r\n\r\n",
      );
      if (head.length > 0) socket.write(`head:${head.toString("utf-8")}|`);
      socket.on("data", (chunk) => {
        socket.write(`echo:${chunk.toString("utf-8")}`);
      });
    });
    await gateway.releaseUpstreamPort();
    await new Promise<void>((resolve) =>
      upstream.listen(gateway.upstreamPort, "127.0.0.1", () => resolve()),
    );
    cleanups.push(async () => {
      abort.abort();
      await gateway.close();
      for (const socket of upstreamSockets) socket.destroy();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    });

    // Queue an upgrade while suspended, then release via resume().
    const port = Number(new URL(gateway.origin).port);
    const queuedUpgrade = new Promise<{
      statusCode: number | undefined;
      echoPath: string | string[] | undefined;
      socket: Duplex;
      initial: Buffer;
    }>((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        path: "/ws?room=alpha",
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
        },
      });
      req.once("error", reject);
      req.once("upgrade", (res, socket, head) => {
        resolve({
          statusCode: res.statusCode,
          echoPath: res.headers["x-echo-path"],
          socket,
          initial: head,
        });
      });
      req.end();
    });

    await delay();
    gateway.resume();
    const { statusCode, echoPath, socket } = await queuedUpgrade;
    expect(statusCode).toBe(101);
    expect(echoPath).toBe("/ws?room=alpha");

    const reply = await new Promise<string>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("data", (chunk) => resolve(chunk.toString("utf-8")));
      socket.write("ping");
    });
    expect(reply).toBe("echo:ping");
    releaseHold?.();

    // Non-101 upstream rejection is relayed verbatim.
    const rejected = await new Promise<{ statusCode: number; body: string }>(
      (resolve, reject) => {
        const req = http.request({
          hostname: "127.0.0.1",
          port,
          path: "/reject",
          headers: { Connection: "Upgrade", Upgrade: "websocket" },
        });
        req.once("error", reject);
        req.once("response", (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk));
          res.once("end", () =>
            resolve({ statusCode: res.statusCode ?? 0, body }),
          );
        });
        req.end();
      },
    );
    expect(rejected).toEqual({ statusCode: 401, body: "denied" });

    // suspend() tears down active tunnels immediately without waiting drainTimeoutMs (5s).
    const closed = new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
    });
    const startedAt = Date.now();
    await gateway.suspend();
    await closed;
    expect(Date.now() - startedAt).toBeLessThan(1_000);

    // Failed gateway replies 503 to upgrade requests.
    gateway.fail(new Error("ws upstream down"));
    const failedUpgrade = await new Promise<{
      statusCode: number;
      body: string;
    }>((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        path: "/ws",
        headers: { Connection: "Upgrade", Upgrade: "websocket" },
      });
      req.once("error", reject);
      req.once("response", (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.once("end", () =>
          resolve({ statusCode: res.statusCode ?? 0, body }),
        );
      });
      req.end();
    });
    expect(failedUpgrade.statusCode).toBe(503);
    expect(failedUpgrade.body).toContain("ws upstream down");
  });

  it("forwards HTTPS (wss) upgrades over TLS", async () => {
    const abort = new AbortController();
    const gateway = await startDevServerGateway({
      port: 0,
      tls: TEST_TLS,
      signal: abort.signal,
    });
    const upstream = https.createServer(TEST_TLS, (_req, res) => {
      res.writeHead(426).end();
    });
    upstream.on("upgrade", (_req, socket: Duplex) => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
      );
      socket.on("data", (chunk) => {
        socket.write(`tls:${chunk.toString("utf-8")}`);
      });
    });
    await gateway.releaseUpstreamPort();
    await new Promise<void>((resolve) =>
      upstream.listen(gateway.upstreamPort, "127.0.0.1", () => resolve()),
    );
    cleanups.push(async () => {
      abort.abort();
      await gateway.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    });

    gateway.resume();
    const port = Number(new URL(gateway.origin).port);
    const socket = await new Promise<Duplex>((resolve, reject) => {
      const req = https.request({
        hostname: "127.0.0.1",
        port,
        path: "/secure-ws",
        headers: { Connection: "Upgrade", Upgrade: "websocket" },
        rejectUnauthorized: false,
      });
      req.once("error", reject);
      req.once("upgrade", (_res, upgradedSocket) => resolve(upgradedSocket));
      req.end();
    });

    const reply = await new Promise<string>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("data", (chunk) => resolve(chunk.toString("utf-8")));
      socket.write("hello");
    });
    expect(reply).toBe("tls:hello");
    socket.destroy();
  });
});

// Test-only localhost certificate and key.
const TEST_TLS = {
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgUBDiaxMnQZcq5zej
YkPCp/ZRod6RSR8BeseOrgrWOyyhRANCAATr3f4zywUUFoH76gFL6fmi5Jnfa3Z+
H/2g0WX/9Tb/JBpxSKAn8s+6Q6x98uEKpPYeh8A8qw50uhKG1f7DJV+v
-----END PRIVATE KEY-----`,
  cert: `-----BEGIN CERTIFICATE-----
MIIBfDCCASOgAwIBAgIUYaKm+FWGMGs6A0+wi5SQRIaPETgwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTAyMTA4NDYyMloXDTM2MTAxODA4
NDYyMlowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAE693+M8sFFBaB++oBS+n5ouSZ32t2fh/9oNFl//U2/yQacUigJ/LPukOs
ffLhCqT2HofAPKsOdLoShtX+wyVfr6NTMFEwHQYDVR0OBBYEFNn5ELEaDB/Ga5TF
gSLxKn4+18CiMB8GA1UdIwQYMBaAFNn5ELEaDB/Ga5TFgSLxKn4+18CiMA8GA1Ud
EwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDRwAwRAIgbR9wpN6sHtlJfZKLMfY3/KTR
Q54SyXGzB7x8JcNvLCkCIFpDbdpA41LMIFdmHd6rvOJo4Guoif4w7Wd0nyvtxQYj
-----END CERTIFICATE-----`,
};
