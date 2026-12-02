import { ServerError } from "@evjs/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CreateAppOptions,
  createApp as createServerApp,
} from "../src/app/app.js";
import type {
  FrameworkRuntime,
  PprRegionCacheEntry,
  ServerRenderContext,
} from "../src/framework-rendering/framework.js";
import {
  createFrameworkRenderCoordinator,
  createModuleRenderCoordinator,
} from "../src/framework-rendering/framework.js";
import { createReactFrameworkServer } from "../src/framework-rendering/react.js";
import { requestLogger } from "../src/index.js";
import {
  createServerFunctionRegistry,
  type ServerFn,
  type ServerFunctionRegistry,
} from "../src/server-functions/registry.js";

type SpaFrameworkRuntime = FrameworkRuntime & {
  routing: Extract<FrameworkRuntime["routing"], { kind: "spa" }>;
};

type MpaFrameworkRuntime = FrameworkRuntime & {
  routing: Extract<FrameworkRuntime["routing"], { kind: "mpa" }>;
};

describe("createApp", () => {
  let serverFunctions: ServerFunctionRegistry;

  beforeEach(() => {
    serverFunctions = createServerFunctionRegistry();
  });

  const registerServerFunction = (fn: ServerFn, id: string) =>
    serverFunctions.register(id, fn);

  function createApp(options?: CreateAppOptions) {
    if (options === undefined) {
      return createServerApp({ serverFunctions });
    }
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      return createServerApp(options);
    }
    return createServerApp({ ...options, serverFunctions });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("uses the build-time endpoint define by default", async () => {
    vi.stubGlobal("__EVJS_FUNCTION_ENDPOINT__", "/api/rpc");
    registerServerFunction(async () => "ok", "fn1");

    const app = createApp();
    const res = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fnId: "fn1", args: [] }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "ok" });
  });

  it("isolates server functions between apps in the same realm", async () => {
    vi.stubGlobal("__EVJS_FUNCTION_ENDPOINT__", "/api/rpc");
    const firstFunctions = createServerFunctionRegistry();
    const secondFunctions = createServerFunctionRegistry();
    firstFunctions.register("shared", () => "first");
    firstFunctions.register("first-only", () => "first-only");
    secondFunctions.register("shared", () => "second");
    secondFunctions.register("second-only", () => "second-only");
    const firstApp = createServerApp({ serverFunctions: firstFunctions });
    const secondApp = createServerApp({ serverFunctions: secondFunctions });
    const call = (app: ReturnType<typeof createServerApp>, fnId: string) =>
      app.request("/api/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fnId, args: [] }),
      });

    const firstShared = await call(firstApp, "shared");
    const secondShared = await call(secondApp, "shared");
    expect(await firstShared.json()).toEqual({ result: "first" });
    expect(await secondShared.json()).toEqual({ result: "second" });

    const firstCannotCallSecond = await call(firstApp, "second-only");
    const secondCannotCallFirst = await call(secondApp, "first-only");
    expect(firstCannotCallSecond.status).toBe(404);
    expect(await firstCannotCallSecond.json()).toEqual({
      error: 'Server function "second-only" not found',
      fnId: "second-only",
      status: 404,
    });
    expect(secondCannotCallFirst.status).toBe(404);
    expect(await secondCannotCallFirst.json()).toEqual({
      error: 'Server function "first-only" not found',
      fnId: "first-only",
      status: 404,
    });
  });

  it("keeps server function endpoints exact without collapsing empty segments", async () => {
    vi.stubGlobal("__EVJS_FUNCTION_ENDPOINT__", "/api/rpc");
    const serverFunction = vi.fn(async () => "ok");
    registerServerFunction(serverFunction, "fn1");
    const app = createApp();
    const request = (path: string) =>
      app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fnId: "fn1", args: [] }),
      });

    const trailingSlash = await request("/api/rpc/");
    const repeatedTrailingSlash = await request("/api/rpc//");
    const descendant = await request("/api/rpc/child");

    expect(trailingSlash.status).toBe(200);
    expect(repeatedTrailingSlash.status).toBe(404);
    expect(descendant.status).toBe(404);
    expect(serverFunction).toHaveBeenCalledTimes(1);
  });

  it("uses the framework runtime server function endpoint when available", async () => {
    vi.stubGlobal("__EVJS_FUNCTION_ENDPOINT__", "/stale/rpc");
    registerServerFunction(async () => "ok", "fn1");
    const manifest = createManifest();
    manifest.runtime.server = {
      basepath: "/framework",
      fn: "framework/fn",
    };

    const app = createApp({
      framework: {
        runtime: manifest,
      },
    });
    const stale = await app.request("/stale/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fnId: "fn1", args: [] }),
    });
    const res = await app.request("/framework/fn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fnId: "fn1", args: [] }),
    });

    expect(stale.status).toBe(404);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "ok" });
  });

  it("defaults omitted server function RPC args to an empty array", async () => {
    vi.stubGlobal("__EVJS_FUNCTION_ENDPOINT__", "/api/rpc");
    registerServerFunction((...args: unknown[]) => args, "fn1");

    const app = createApp();
    const res = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fnId: "fn1" }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: [] });
  });

  it("accepts server function RPC requests with JSON content type parameters", async () => {
    vi.stubGlobal("__EVJS_FUNCTION_ENDPOINT__", "/api/rpc");
    registerServerFunction(async () => "ok", "fn1");

    const app = createApp();
    const res = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "Application/JSON; charset=utf-8" },
      body: JSON.stringify({ fnId: "fn1", args: [] }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "ok" });
  });

  it("rejects server function RPC requests without a JSON content type", async () => {
    vi.stubGlobal("__EVJS_FUNCTION_ENDPOINT__", "/api/rpc");
    registerServerFunction(async () => "ok", "fn1");

    const app = createApp();
    const unsupported = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ fnId: "fn1", args: [] }),
    });
    expect(unsupported.status).toBe(415);
    expect(await unsupported.json()).toEqual({
      error:
        'Server function requests must use Content-Type "application/json".',
      fnId: "",
      status: 415,
    });

    const missing = await app.request("/api/rpc", {
      method: "POST",
      body: new TextEncoder().encode(JSON.stringify({ fnId: "fn1", args: [] })),
    });
    expect(missing.status).toBe(415);
    expect(await missing.json()).toEqual({
      error:
        'Server function requests must use Content-Type "application/json".',
      fnId: "",
      status: 415,
    });
  });

  it("returns structured success JSON for undefined server function results", async () => {
    vi.stubGlobal("__EVJS_FUNCTION_ENDPOINT__", "/api/rpc");
    registerServerFunction(async () => undefined, "void-fn");

    const app = createApp();
    const res = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fnId: "void-fn", args: [] }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });

  it("rejects malformed server function RPC request bodies", async () => {
    vi.stubGlobal("__EVJS_FUNCTION_ENDPOINT__", "/api/rpc");
    registerServerFunction(async () => "ok", "fn1");
    const app = createApp();

    const invalidJson = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toEqual({
      error: "Malformed request body",
      fnId: "",
      status: 400,
    });

    const emptyBody = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    expect(emptyBody.status).toBe(400);
    expect(await emptyBody.json()).toEqual({
      error: "Malformed request body",
      fnId: "",
      status: 400,
    });
  });

  it("rejects malformed server function RPC payloads", async () => {
    vi.stubGlobal("__EVJS_FUNCTION_ENDPOINT__", "/api/rpc");
    registerServerFunction(async () => "ok", "fn1");
    const app = createApp();

    const missingFn = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([]),
    });
    expect(missingFn.status).toBe(400);
    expect(await missingFn.json()).toEqual({
      error: "Missing or invalid 'fnId' in request body",
      fnId: "",
      status: 400,
    });

    const whitespaceFn = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fnId: " fn1 ", args: [] }),
    });
    expect(whitespaceFn.status).toBe(400);
    expect(await whitespaceFn.json()).toEqual({
      error: "Missing or invalid 'fnId' in request body",
      fnId: " fn1 ",
      status: 400,
    });

    const invalidArgs = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fnId: "fn1", args: { name: "Alice" } }),
    });
    expect(invalidArgs.status).toBe(400);
    expect(await invalidArgs.json()).toEqual({
      error: "'args' must be an array",
      fnId: "fn1",
      status: 400,
    });

    const nullArgs = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fnId: "fn1", args: null }),
    });
    expect(nullArgs.status).toBe(400);
    expect(await nullArgs.json()).toEqual({
      error: "'args' must be an array",
      fnId: "fn1",
      status: 400,
    });
  });

  it("returns structured JSON for oversized server function RPC payloads", async () => {
    vi.stubGlobal("__EVJS_FUNCTION_ENDPOINT__", "/api/rpc");
    registerServerFunction(async () => "ok", "fn1");
    const app = createApp();

    const res = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fnId: "fn1",
        args: ["x".repeat(1024 * 1024)],
      }),
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: "Server function request body exceeds the 1 MiB limit.",
      fnId: "",
      status: 413,
    });
  });

  it("returns structured JSON when server function results are not serializable", async () => {
    vi.stubGlobal("__EVJS_FUNCTION_ENDPOINT__", "/api/rpc");
    registerServerFunction(async () => 1n, "big-result");
    registerServerFunction(async () => {
      throw new ServerError("Invalid data", {
        status: 400,
        data: { value: 1n },
      });
    }, "big-error-data");
    const app = createApp();

    const result = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fnId: "big-result", args: [] }),
    });
    expect(result.status).toBe(500);
    expect(await result.json()).toEqual({
      error: "Server function response is not JSON serializable.",
      fnId: "big-result",
      status: 500,
    });

    const errorData = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fnId: "big-error-data", args: [] }),
    });
    expect(errorData.status).toBe(500);
    expect(await errorData.json()).toEqual({
      error: "Server function response is not JSON serializable.",
      fnId: "big-error-data",
      status: 500,
    });
  });

  it("returns 405 for non-POST server function RPC requests before framework rendering", async () => {
    const manifest = createManifest();
    manifest.runtime.server = {
      basepath: "/api",
      fn: "api/rpc",
    };
    manifest.routing.routes.push({
      id: "rpc-page",
      path: "/api/rpc",
      pageId: "dashboard",
    });
    const app = createApp({
      framework: {
        runtime: manifest,
        render() {
          return "<h1>framework fallback</h1>";
        },
      },
    });

    const get = await app.request("/api/rpc", { method: "GET" });
    expect(get.status).toBe(405);
    expect(get.headers.get("Allow")).toBe("POST");
    expect(await get.json()).toEqual({
      error: "Method Not Allowed",
      fnId: "",
      status: 405,
    });

    const head = await app.request("/api/rpc", { method: "HEAD" });
    expect(head.status).toBe(405);
    expect(head.headers.get("Allow")).toBe("POST");
    expect(await head.text()).toBe("");
  });

  it("rejects invalid app option shapes", () => {
    const manifest = createManifest();

    expect(() => createApp(null as never)).toThrow(
      "[evjs] createApp() options must be an object.",
    );
    expect(() => createApp([] as never)).toThrow(
      "[evjs] createApp() options must be an object.",
    );

    expect(() => createApp({ routes: {} as never })).toThrow(
      "[evjs] createApp() routes must be an array of route handlers.",
    );
    expect(() => createApp({ middlewares: [null as never] })).toThrow(
      "[evjs] createApp() middlewares[0] must be a middleware function.",
    );
    expect(() => createServerApp({ serverFunctions: {} as never })).toThrow(
      "[evjs] createApp() serverFunctions must be created by createServerFunctionRegistry().",
    );
    expect(() => createApp({ framework: [] as never })).toThrow(
      "[evjs] createApp() framework must be a framework server object.",
    );
    expect(() => createApp({ framework: { runtime: null } as never })).toThrow(
      "[evjs] createApp() framework.runtime must be a framework runtime object.",
    );
    expect(() =>
      createApp({
        framework: { runtime: { ...manifest, version: 2 } } as never,
      }),
    ).toThrow("[evjs] createApp() framework.runtime.version must be 1.");
    expect(() =>
      createApp({
        framework: { runtime: { ...manifest, buildId: "build.1" } } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.buildId must contain only letters, numbers, underscores, or hyphens.",
    );
    expect(() =>
      createApp({
        framework: { runtime: { ...manifest, runtime: null } } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.runtime must be an object.",
    );
    expect(() =>
      createApp({
        framework: {
          runtime: {
            ...manifest,
            routing: { ...manifest.routing, pages: null },
          },
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.routing.pages must be an object.",
    );
    expect(() =>
      createApp({
        framework: {
          runtime: {
            ...manifest,
            pages: manifest.routing.pages,
            routes: manifest.routing.routes,
          },
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.pages and createApp() framework.runtime.routes are not supported. Use createApp() framework.runtime.routing.",
    );

    const renderingManifest = createManifest();
    renderingManifest.routing.pages.dashboard.rendering = {
      component: "server",
      html: "server",
      streaming: "yes",
      hydrate: "load",
    } as never;
    expect(() =>
      createApp({ framework: { runtime: renderingManifest } }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.routing.pages.dashboard.rendering.streaming must be a boolean.",
    );

    const metadataManifest = createManifest();
    metadataManifest.routing.pages.dashboard.metadata = {
      title: 42,
    } as never;
    expect(() =>
      createApp({ framework: { runtime: metadataManifest } }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.routing.pages.dashboard.metadata.title must be a string.",
    );

    const metaManifest = createManifest();
    metaManifest.routing.pages.dashboard.metadata = {
      meta: { Description: "first", description: "second" },
    };
    expect(() => createApp({ framework: { runtime: metaManifest } })).toThrow(
      '[evjs] createApp() framework.runtime.routing.pages.dashboard.metadata.meta keys "Description" and "description" conflict because HTML meta names are ASCII case-insensitive.',
    );

    const documentManifest = createManifest();
    documentManifest.routing.pages.dashboard.document = {
      beforeContent: 42,
      betweenContentAndData: "",
      afterData: "",
    } as never;
    expect(() =>
      createApp({ framework: { runtime: documentManifest } }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.routing.pages.dashboard.document.beforeContent must be a string.",
    );

    const pprManifest = createManifest();
    pprManifest.routing.pages.dashboard.ppr = {
      delivery: "stream",
      shell: { js: "dashboard-ppr-shell.js", css: [] } as never,
      regions: {},
    };
    expect(() => createApp({ framework: { runtime: pprManifest } })).toThrow(
      "[evjs] createApp() framework.runtime.routing.pages.dashboard.ppr.shell.js must be an array.",
    );

    expect(() =>
      createApp({
        framework: {
          runtime: {
            ...manifest,
            routing: { ...manifest.routing, routes: {} },
          },
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.routing.routes must be an array.",
    );
    expect(() =>
      createApp({
        framework: {
          runtime: {
            ...manifest,
            routing: {
              ...manifest.routing,
              routes: [{ id: "dashboard", path: "dashboard" }],
            },
          },
        } as never,
      }),
    ).toThrow(
      '[evjs] createApp() framework.runtime.routing.routes[0].path must start with "/".',
    );
    expect(() =>
      createApp({
        framework: {
          runtime: {
            ...manifest,
            routing: {
              ...manifest.routing,
              routes: [{ id: "missing", path: "/missing", pageId: "missing" }],
            },
          },
        } as never,
      }),
    ).toThrow(
      '[evjs] createApp() framework.runtime.routing.routes[0].pageId "missing" does not match any runtime.routing.pages entry.',
    );
    expect(() =>
      createApp({
        framework: {
          runtime: {
            ...manifest,
            runtime: { server: "runtime" },
          },
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.runtime.server must be an object.",
    );
    expect(() =>
      createApp({
        framework: {
          runtime: {
            ...manifest,
            runtime: { ...manifest.runtime, transport: [] },
          },
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.runtime.transport must be an object.",
    );
    expect(() =>
      createApp({
        framework: {
          runtime: {
            ...manifest,
            runtime: { server: { fn: "__evjs/fn" } },
          },
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.runtime.server.basepath must be a non-empty pathname.",
    );
    expect(() =>
      createApp({
        framework: {
          runtime: {
            ...manifest,
            runtime: {
              server: {
                basepath: "/__evjs",
                fn: "__evjs/fn?debug=1",
              },
            },
          },
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.runtime.server.fn must not include a query string or hash.",
    );
    expect(() =>
      createApp({
        framework: {
          runtime: {
            ...manifest,
            runtime: {
              server: {
                basepath: "/__evjs",
                fn: "__evjs/fn",
                ppr: " /__evjs/ppr ",
              },
            },
          },
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.runtime.server.ppr must not contain leading or trailing whitespace.",
    );
    expect(() =>
      createApp({
        framework: {
          runtime: {
            ...manifest,
            runtime: {
              server: {
                basepath: "/__evjs",
                fn: "__evjs/fn",
                rsc: "__evjs/rsc?flight=1",
              },
            },
          },
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.runtime.server.rsc must not include a query string or hash.",
    );
    expect(() =>
      createApp({
        framework: {
          runtime: {
            ...manifest,
            server: { renderers: [] },
          },
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.runtime.server.renderers must be an object.",
    );
    expect(() =>
      createApp({
        framework: {
          runtime: {
            ...manifest,
            server: {
              assets: { js: [], css: [] },
              renderers: {
                "dashboard.server": {
                  kind: "page-server",
                  assets: { js: [], css: [] },
                },
              },
            },
          },
        } as never,
      }),
    ).toThrow(
      '[evjs] createApp() framework.runtime.server.renderers key "dashboard.server" must contain only letters, numbers, underscores, or hyphens.',
    );
    expect(() =>
      createApp({
        framework: { runtime: { ...manifest, rsc: "rsc" } } as never,
      }),
    ).toThrow("[evjs] createApp() framework.runtime.rsc must be an object.");
    const rscManifest = createManifest();
    rscManifest.rsc = {
      pages: {
        dashboard: {
          renderer: "dashboard-rsc",
          assets: { js: [], css: [""] } as never,
        },
      },
    };
    expect(() => createApp({ framework: { runtime: rscManifest } })).toThrow(
      "[evjs] createApp() framework.runtime.rsc.pages.dashboard.assets.css must contain only non-empty strings.",
    );

    const publicRscManifest = createManifest();
    configureRscPage(publicRscManifest);
    publicRscManifest.rsc = {
      pages: {
        dashboard: {
          renderer: "dashboard-rsc",
          assets: { js: ["dashboard-rsc.js"], css: [] },
        },
      },
    };
    expect(() =>
      createApp({
        framework: {
          runtime: publicRscManifest,
          render: () => new Response("ok"),
        },
      }),
    ).not.toThrow();

    expect(() =>
      createApp({
        framework: { runtime: manifest, render: "render" } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.render must be a render function or coordinator object.",
    );
    expect(() =>
      createApp({
        framework: { runtime: manifest, rsc: { match: () => true } } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.rsc must be an RSC Flight function or coordinator object.",
    );
    expect(() =>
      createApp({ framework: { runtime: manifest, ppr: [] } as never }),
    ).toThrow("[evjs] createApp() framework.ppr must be an object.");
    expect(() =>
      createApp({
        framework: {
          runtime: manifest,
          ppr: { regionCache: { get: () => undefined } },
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.ppr.regionCache must provide get() and set() methods.",
    );
    expect(() =>
      createApp({
        framework: {
          runtime: manifest,
          ppr: {
            regionCache: {
              get: () => undefined,
              set: () => {},
              delete: "delete",
            },
          },
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.ppr.regionCache.delete must be a function when provided.",
    );
    expect(() =>
      createApp({
        framework: {
          runtime: manifest,
          ppr: { staleWhileRevalidate: 1.5 },
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.ppr.staleWhileRevalidate must be a positive integer number of seconds.",
    );
    expect(() =>
      createApp({
        framework: {
          runtime: manifest,
          allowPageRenderRequest: "allow",
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.allowPageRenderRequest must be a function.",
    );
  });

  it.each([
    ["zero", 0],
    ["negative", -1],
    ["fractional", 1.5],
    ["NaN", Number.NaN],
    ["infinite", Number.POSITIVE_INFINITY],
    ["unsafe", Number.MAX_SAFE_INTEGER + 1],
    ["non-number", "2"],
  ])("rejects a %s PPR region cache entry limit", (_name, limit) => {
    expect(() =>
      createApp({
        framework: {
          runtime: createManifest(),
          ppr: { maxRegionCacheEntries: limit },
        } as never,
      }),
    ).toThrow(
      "[evjs] createApp() framework.ppr.maxRegionCacheEntries must be a positive integer.",
    );
  });

  it("rejects ambiguous runtime path encodings before mounting handlers", () => {
    const unicodeBasePath = createManifest();
    unicodeBasePath.runtime.server.basepath = "/运行时";
    expect(() =>
      createApp({ framework: { runtime: unicodeBasePath } }),
    ).toThrow(
      "framework.runtime.runtime.server.basepath must use non-empty ASCII URL-safe segments",
    );

    const encodedEndpoint = createManifest();
    encodedEndpoint.runtime.server.fn = "__evjs/%66n";
    expect(() =>
      createApp({ framework: { runtime: encodedEndpoint } }),
    ).toThrow(
      "framework.runtime.runtime.server.fn must use non-empty ASCII URL-safe segments",
    );
  });

  it("rejects invalid app route handler shapes", () => {
    expect(() => createApp({ routes: [null as never] })).toThrow(
      "[evjs] createApp() routes[0] must be a route handler object.",
    );
    expect(() =>
      createApp({
        routes: [
          {
            path: "",
            methods: { GET: async () => new Response("ok") },
            middlewares: [],
          },
        ],
      }),
    ).toThrow("[evjs] createApp() routes[0].path must be a non-empty string.");
    expect(() =>
      createApp({
        routes: [
          {
            path: "api/items",
            methods: { GET: async () => new Response("ok") },
            middlewares: [],
          } as never,
        ],
      }),
    ).toThrow('[evjs] createApp() routes[0].path must start with "/".');
    expect(() =>
      createApp({
        routes: [
          {
            path: "/api/items ",
            methods: { GET: async () => new Response("ok") },
            middlewares: [],
          } as never,
        ],
      }),
    ).toThrow("[evjs] createApp() routes[0].path must not contain whitespace.");
    expect(() =>
      createApp({
        routes: [
          {
            path: "/api/items?filter=all",
            methods: { GET: async () => new Response("ok") },
            middlewares: [],
          } as never,
        ],
      }),
    ).toThrow(
      "[evjs] createApp() routes[0].path must not include a query string or hash.",
    );
    expect(() =>
      createApp({
        routes: [
          {
            path: "/api/items/:",
            methods: { GET: async () => new Response("ok") },
            middlewares: [],
          } as never,
        ],
      }),
    ).toThrow(
      '[evjs] createApp() routes[0].path contains dynamic segment ":" without a param name.',
    );
    expect(() =>
      createApp({
        routes: [
          {
            path: "/api/items/:constructor",
            methods: { GET: async () => new Response("ok") },
            middlewares: [],
          } as never,
        ],
      }),
    ).toThrow(
      '[evjs] createApp() routes[0].path uses reserved dynamic param name "constructor" in segment ":constructor". Use a safe application-specific name.',
    );
    expect(() =>
      createApp({
        routes: [
          {
            path: "/api/users/:userId/posts/:userId",
            methods: { GET: async () => new Response("ok") },
            middlewares: [],
          } as never,
        ],
      }),
    ).toThrow(
      '[evjs] createApp() routes[0].path uses duplicate dynamic param name "userId" in segment ":userId". Use unique param names within one route path.',
    );
    expect(() =>
      createApp({
        routes: [
          {
            path: "/api/items",
            methods: null,
            middlewares: [],
          } as never,
        ],
      }),
    ).toThrow("[evjs] createApp() routes[0].methods must be an object map.");
    expect(() =>
      createApp({
        routes: [
          {
            path: "/api/items",
            methods: { get: async () => new Response("ok") },
            middlewares: [],
          } as never,
        ],
      }),
    ).toThrow(
      "[evjs] createApp() routes[0].methods.get is not a supported HTTP method.",
    );
    expect(() =>
      createApp({
        routes: [
          {
            path: "/api/items",
            methods: { GET: "not a function" },
            middlewares: [],
          } as never,
        ],
      }),
    ).toThrow("[evjs] createApp() routes[0].methods.GET must be a function.");
    expect(() =>
      createApp({
        routes: [
          {
            path: "/api/items",
            methods: {},
            middlewares: [],
          } as never,
        ],
      }),
    ).toThrow(
      "[evjs] createApp() routes[0].methods must include at least one HTTP method handler.",
    );
    expect(() =>
      createApp({
        routes: [
          {
            path: "/api/items",
            methods: { GET: async () => new Response("ok") },
            middlewares: [null],
          } as never,
        ],
      }),
    ).toThrow(
      "[evjs] createApp() routes[0].middlewares[0] must be a middleware function.",
    );
    expect(() =>
      createApp({
        routes: [
          {
            path: "/api/items",
            methods: { GET: async () => new Response("ok") },
            middlewares: [],
          },
          {
            path: "/api/items",
            methods: { POST: async () => new Response("ok") },
            middlewares: [],
          },
        ],
      }),
    ).toThrow(
      '[evjs] createApp() routes[1].path duplicates route path "/api/items".',
    );
    expect(() =>
      createApp({
        routes: [
          {
            path: "/api/items/:id",
            methods: { GET: async () => new Response("ok") },
            middlewares: [],
          },
          {
            path: "/api/items/:itemId",
            methods: { POST: async () => new Response("ok") },
            middlewares: [],
          },
        ],
      }),
    ).toThrow(
      '[evjs] createApp() routes[1].path has the same route shape as routes[0].path "/api/items/:id". Use one route handler per URL shape.',
    );
    expect(() =>
      createApp({
        routes: [
          {
            path: "/users",
            methods: { GET: async () => new Response("ok") },
            middlewares: [],
          },
          {
            path: "/%75sers",
            methods: { POST: async () => new Response("ok") },
            middlewares: [],
          },
        ],
      }),
    ).toThrow(
      '[evjs] createApp() routes[1].path has the same route shape as routes[0].path "/users". Use one route handler per URL shape.',
    );
  });

  it("logs server requests through the request logger middleware", async () => {
    const manifest = createManifest();
    const clockValues = [10, 22.345];
    const logs: Array<{ message: string; status: number; path: string }> = [];
    const app = createApp({
      middlewares: [
        requestLogger({
          includeSearch: true,
          clock: () => clockValues.shift() ?? 22.345,
          logger(message, entry) {
            logs.push({
              message,
              status: entry.status,
              path: entry.path,
            });
          },
        }),
      ],
      framework: {
        runtime: manifest,
        render(ctx) {
          return `<h1>${ctx.pageId}</h1>`;
        },
      },
    });

    const res = await app.request("/dashboard?trace=1");

    expect(res.status).toBe(200);
    expect(logs).toEqual([
      {
        message: "[evjs:server] GET /dashboard?trace=1 200 12.35ms",
        status: 200,
        path: "/dashboard?trace=1",
      },
    ]);
  });

  it("routes framework page requests through the server render coordinator", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        render(ctx) {
          return `<h1>${ctx.pageId}:${ctx.page?.render}</h1>`;
        },
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(await res.text()).toBe("<h1>dashboard:ssr</h1>");
  });

  it("routes MPA Document URLs without exposing their semantic Page routes", async () => {
    const manifest = createMpaManifest();
    manifest.routing.pages.index = {
      ...manifest.routing.pages.dashboard,
      path: "/",
      routeId: "index",
    };
    manifest.routing.pages.about = {
      ...manifest.routing.pages.dashboard,
      path: "/about",
      routeId: "about",
    };
    delete manifest.routing.pages.dashboard;
    manifest.server = {};
    const app = createApp({
      framework: {
        runtime: manifest,
        render(ctx) {
          return `<h1>${ctx.pageId}:${ctx.route?.path}</h1>`;
        },
      },
    });

    const rootDocument = await app.request("/index.html");
    const aboutDocument = await app.request("/about.html");
    const rootRoute = await app.request("/");
    const aboutRoute = await app.request("/about");

    expect(rootDocument.status).toBe(200);
    await expect(rootDocument.text()).resolves.toBe("<h1>index:/</h1>");
    expect(aboutDocument.status).toBe(200);
    await expect(aboutDocument.text()).resolves.toBe("<h1>about:/about</h1>");
    expect(rootRoute.status).toBe(404);
    expect(aboutRoute.status).toBe(404);
  });

  it("prefers a real MPA .html semantic route over Document fallback", async () => {
    const manifest = createMpaManifest();
    manifest.routing.pages.literal = {
      ...manifest.routing.pages.dashboard,
      path: "/dashboard.html",
      routeId: "literal",
    };
    const app = createApp({
      framework: {
        runtime: manifest,
        render(ctx) {
          return `<h1>${ctx.pageId}</h1>`;
        },
      },
    });

    const response = await app.request("/dashboard.html");

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("<h1>literal</h1>");
  });

  it("matches framework pages without collapsing empty path segments", async () => {
    const manifest = createManifest();
    const render = vi.fn(() => "<h1>dashboard</h1>");
    const app = createApp({ framework: { runtime: manifest, render } });

    const trailingSlash = await app.request("/dashboard/");
    const repeatedTrailingSlash = await app.request("/dashboard//");

    expect(trailingSlash.status).toBe(200);
    expect(repeatedTrailingSlash.status).toBe(404);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("does not infer framework pages without a canonical runtime route", async () => {
    const manifest = createManifest();
    manifest.routing.routes = [];
    const render = vi.fn(() => "<h1>dashboard</h1>");
    const app = createApp({ framework: { runtime: manifest, render } });

    const response = await app.request("/dashboard");

    expect(response.status).toBe(404);
    expect(render).not.toHaveBeenCalled();
  });

  it("reports page render request guard exceptions with evjs context", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        allowPageRenderRequest() {
          throw new Error("guard exploded");
        },
        render() {
          return "<h1>unreachable</h1>";
        },
      },
    });

    const res = await app.request("/dashboard");
    expect(res.status).toBe(500);
    await expect(res.text()).resolves.toContain(
      "[evjs] framework.allowPageRenderRequest failed: guard exploded",
    );

    const head = await app.request("/dashboard", { method: "HEAD" });
    expect(head.status).toBe(500);
    expect(await head.text()).toBe("");
  });

  it("redacts SSR guard, match, and render exceptions in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const manifest = createManifest();
    const guardError = new Error("guard credential leaked");
    const matchError = new Error("match credential leaked");
    const renderError = new Error("render credential leaked");
    const guardApp = createApp({
      framework: {
        runtime: manifest,
        allowPageRenderRequest() {
          throw guardError;
        },
        render() {
          return "<h1>unreachable</h1>";
        },
      },
    });
    const matchApp = createApp({
      framework: {
        runtime: manifest,
        render: {
          match() {
            throw matchError;
          },
          render() {
            return "<h1>unreachable</h1>";
          },
        },
      },
    });
    const renderApp = createApp({
      framework: {
        runtime: manifest,
        render() {
          throw renderError;
        },
      },
    });

    const responses = [
      await guardApp.request("/dashboard"),
      await matchApp.request("/dashboard"),
      await renderApp.request("/dashboard"),
    ];

    for (const response of responses) {
      expect(response.status).toBe(500);
      await expect(response.text()).resolves.toBe("Internal server error");
    }
    expect(consoleError).toHaveBeenCalledWith(
      "[evjs] framework.allowPageRenderRequest failed:",
      guardError,
    );
    expect(consoleError).toHaveBeenCalledWith(
      "[evjs] Framework render coordinator match failed:",
      matchError,
    );
    expect(consoleError).toHaveBeenCalledWith(
      "[evjs] Framework render coordinator render failed:",
      renderError,
    );
  });

  it("uses explicit page render guard responses", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        allowPageRenderRequest() {
          return new Response("blocked by guard", {
            status: 403,
            headers: { "x-evjs-guard": "blocked" },
          });
        },
        render() {
          return "<h1>unreachable</h1>";
        },
      },
    });

    const res = await app.request("/dashboard");
    expect(res.status).toBe(403);
    expect(res.headers.get("x-evjs-guard")).toBe("blocked");
    await expect(res.text()).resolves.toBe("blocked by guard");

    const head = await app.request("/dashboard", { method: "HEAD" });
    expect(head.status).toBe(403);
    expect(head.headers.get("x-evjs-guard")).toBe("blocked");
    expect(await head.text()).toBe("");
  });

  it("awaits async page render request guard results", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        async allowPageRenderRequest(request) {
          return request.headers.get("x-evjs-render") === "1";
        },
        render(ctx) {
          return `<h1>${ctx.pageId}</h1>`;
        },
      },
    });

    const skipped = await app.request("/dashboard");
    const allowed = await app.request("/dashboard", {
      headers: { "x-evjs-render": "1" },
    });

    expect(skipped.status).toBe(404);
    expect(allowed.status).toBe(200);
    await expect(allowed.text()).resolves.toBe("<h1>dashboard</h1>");
  });

  it("awaits async page render request guard responses", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        async allowPageRenderRequest() {
          return new Response("async guard blocked", {
            status: 401,
            headers: { "x-evjs-guard": "async" },
          });
        },
        render() {
          return "<h1>unreachable</h1>";
        },
      },
    });

    const res = await app.request("/dashboard");
    expect(res.status).toBe(401);
    expect(res.headers.get("x-evjs-guard")).toBe("async");
    await expect(res.text()).resolves.toBe("async guard blocked");

    const head = await app.request("/dashboard", { method: "HEAD" });
    expect(head.status).toBe(401);
    expect(head.headers.get("x-evjs-guard")).toBe("async");
    expect(await head.text()).toBe("");
  });

  it("reports invalid page render request guard results", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        allowPageRenderRequest() {
          return "yes" as never;
        },
        render() {
          return "<h1>unreachable</h1>";
        },
      },
    });

    const res = await app.request("/dashboard");
    expect(res.status).toBe(500);
    await expect(res.text()).resolves.toContain(
      "[evjs] framework.allowPageRenderRequest must return a boolean or Response.",
    );

    const head = await app.request("/dashboard", { method: "HEAD" });
    expect(head.status).toBe(500);
    expect(await head.text()).toBe("");
  });

  it("reports invalid framework render results", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        render() {
          return null as never;
        },
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(501);
    await expect(res.text()).resolves.toContain(
      "[evjs] Framework render coordinator returned an invalid result. Expected Response, string, or { html, status?, headers? }.",
    );
  });

  it("reports invalid framework render result metadata", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        render() {
          return { html: "no body status", status: 204 } as never;
        },
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(501);
    await expect(res.text()).resolves.toContain(
      "[evjs] Framework render coordinator status must be an integer HTTP status between 200 and 599 that can include an HTML body.",
    );
  });

  it("serves framework page HEAD requests without a response body", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        render(ctx) {
          return {
            html: `<h1>${ctx.pageId}:${ctx.page?.render}</h1>`,
            headers: { "x-render": "framework" },
          };
        },
      },
    });

    const res = await app.request("/dashboard", { method: "HEAD" });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(res.headers.get("x-render")).toBe("framework");
    expect(await res.text()).toBe("");
  });

  it("matches page renderers for RSC page document requests", async () => {
    const manifest = createManifest();
    configureRscPage(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-server": {
              kind: "page-server",
              owner: { pageId: "dashboard" },
              load: async () => ({
                render(ctx: ServerRenderContext) {
                  return `<h1>${ctx.pageId}:${ctx.page?.render}:${ctx.page?.componentModel}</h1>`;
                },
              }),
            },
          },
        }),
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<h1>dashboard:ssr:rsc</h1>");
  });

  it("matches dynamic runtime routes for framework rendering", async () => {
    const manifest = createManifest();
    manifest.routing.pages.orderDetail = {
      assets: { js: [], css: [] },
      render: "ssr",
      rendering: {
        component: "server",
        html: "server",
        streaming: false,
        hydrate: "load",
      },
    };
    manifest.routing.routes.push({
      id: "order.detail",
      path: "/orders/$orderId",
      pageId: "orderDetail",
    });
    const app = createApp({
      framework: {
        runtime: manifest,
        render(ctx) {
          return `<h1>${ctx.route?.id}:${ctx.pageId}</h1>`;
        },
      },
    });

    const res = await app.request("/orders/123");

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<h1>order.detail:orderDetail</h1>");
  });

  it("prefers the most specific runtime route for framework rendering", async () => {
    const manifest = createManifest();
    manifest.routing.pages.user = {
      assets: { js: [], css: [] },
      render: "ssr",
      rendering: {
        component: "server",
        html: "server",
        streaming: false,
        hydrate: "load",
      },
    };
    manifest.routing.pages.userSettings = {
      assets: { js: [], css: [] },
      render: "ssr",
      rendering: {
        component: "server",
        html: "server",
        streaming: false,
        hydrate: "load",
      },
    };
    manifest.routing.routes.push(
      {
        id: "user",
        path: "/users/$userId",
        pageId: "user",
      },
      {
        id: "user.settings",
        path: "/users/settings",
        pageId: "userSettings",
      },
    );
    const app = createApp({
      framework: {
        runtime: manifest,
        render(ctx) {
          return `<h1>${ctx.route?.id}:${ctx.pageId}</h1>`;
        },
      },
    });

    const res = await app.request("/users/settings");

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<h1>user.settings:userSettings</h1>");
  });

  it("accepts a server render coordinator", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        render: {
          match(ctx) {
            if (ctx.pageId !== "dashboard") return undefined;
            return ctx;
          },
          render(ctx) {
            return {
              html: `<h1>${ctx.route?.path}</h1>`,
              headers: { "x-evjs-render": "coordinator" },
            };
          },
        },
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-evjs-render")).toBe("coordinator");
    expect(await res.text()).toBe("<h1>/dashboard</h1>");
  });

  it("reports invalid framework render coordinator matches", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        render: {
          match() {
            return true as never;
          },
          render() {
            return "<h1>unreachable</h1>";
          },
        },
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(501);
    await expect(res.text()).resolves.toContain(
      "[evjs] Framework render coordinator match() must return a render context or undefined.",
    );
  });

  it("reports framework render coordinator match exceptions with evjs context", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        render: {
          match() {
            throw new Error("match exploded");
          },
          render() {
            return "<h1>unreachable</h1>";
          },
        },
      },
    });

    const res = await app.request("/dashboard");
    expect(res.status).toBe(500);
    await expect(res.text()).resolves.toContain(
      "[evjs] Framework render coordinator match failed: match exploded",
    );

    const head = await app.request("/dashboard", { method: "HEAD" });
    expect(head.status).toBe(500);
    expect(await head.text()).toBe("");
  });

  it("reports framework render coordinator render exceptions with evjs context", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        render: {
          render() {
            throw new Error("render exploded");
          },
        },
      },
    });

    const res = await app.request("/dashboard");
    expect(res.status).toBe(500);
    await expect(res.text()).resolves.toContain(
      "[evjs] Framework render coordinator render failed: render exploded",
    );

    const head = await app.request("/dashboard", { method: "HEAD" });
    expect(head.status).toBe(500);
    expect(await head.text()).toBe("");
  });

  it("loads framework render modules from explicit renderer entries", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-server": {
              kind: "page-server",
              owner: { pageId: "dashboard" },
              load: async () => ({
                render(ctx: ServerRenderContext) {
                  return {
                    html: `<h1>${ctx.pageId}:${ctx.route?.id}</h1>`,
                    headers: { "x-evjs-renderer": "dashboard-server" },
                  };
                },
              }),
            },
          },
        }),
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-evjs-renderer")).toBe("dashboard-server");
    expect(await res.text()).toBe("<h1>dashboard:dashboard</h1>");
  });

  it("retries framework render module loads after transient failures", async () => {
    const manifest = createManifest();
    let loadCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-server": {
              kind: "page-server",
              owner: { pageId: "dashboard" },
              async load() {
                loadCount += 1;
                if (loadCount === 1) {
                  throw new Error("temporary module load failure");
                }
                const loadedAt = loadCount;
                return {
                  render(ctx: ServerRenderContext) {
                    return `<h1>${ctx.pageId}:loaded-${loadedAt}</h1>`;
                  },
                };
              },
            },
          },
        }),
      },
    });

    const first = await app.request("/dashboard");
    const second = await app.request("/dashboard");
    const third = await app.request("/dashboard");

    expect(first.status).toBe(500);
    await expect(first.text()).resolves.toContain(
      "[evjs] Framework render coordinator render failed: temporary module load failure",
    );
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("<h1>dashboard:loaded-2</h1>");
    expect(third.status).toBe(200);
    expect(await third.text()).toBe("<h1>dashboard:loaded-2</h1>");
    expect(loadCount).toBe(2);
  });

  it("uses the PPR shell renderer for PPR pages", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-ppr-shell": {
              kind: "ppr-shell",
              owner: { pageId: "dashboard" },
              load: async () => ({
                default(ctx: ServerRenderContext) {
                  return new Response(
                    `<main><h1>${ctx.page?.render}:${ctx.pageId}</h1><div data-evjs-ppr-region="hero">fallback</div></main>`,
                    {
                      headers: {
                        "Content-Type": "text/html",
                        "Content-Length": "10",
                        ETag: '"stale-shell"',
                      },
                    },
                  );
                },
              }),
            },
            "dashboard-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: (ctx: ServerRenderContext) =>
                  new Response(`<p>${ctx.pageId}:${ctx.regionId}</p>`, {
                    headers: {
                      "Content-Type": "text/html",
                      "Content-Length": "5",
                      ETag: '"stale-region"',
                    },
                  }),
              }),
            },
          },
        }),
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-evjs-ppr")).toBe("merged");
    expect(res.headers.get("Content-Length")).toBeNull();
    expect(res.headers.get("ETag")).toBeNull();
    expect(await res.text()).toBe(
      "<main><h1>ssr:dashboard</h1><p>dashboard:hero</p></main>",
    );

    const pageHead = await app.request("/dashboard", { method: "HEAD" });

    expect(pageHead.status).toBe(200);
    expect(pageHead.headers.get("Content-Length")).toBeNull();
    expect(pageHead.headers.get("ETag")).toBeNull();
    expect(await pageHead.text()).toBe("");

    const region = await app.request("/__evjs/ppr/dashboard/hero");

    expect(region.status).toBe(200);
    expect(region.headers.get("Content-Length")).toBeNull();
    expect(region.headers.get("ETag")).toBeNull();
    expect(await region.text()).toBe("<p>dashboard:hero</p>");

    const regionHead = await app.request("/__evjs/ppr/dashboard/hero", {
      method: "HEAD",
    });

    expect(regionHead.status).toBe(200);
    expect(regionHead.headers.get("x-evjs-page")).toBe("dashboard");
    expect(regionHead.headers.get("x-evjs-ppr-region")).toBe("hero");
    expect(regionHead.headers.get("Content-Length")).toBeNull();
    expect(regionHead.headers.get("ETag")).toBeNull();
    expect(await regionHead.text()).toBe("");
  });

  it("passes and validates the source page URL for direct PPR region requests", async () => {
    const manifest = createManifest();
    manifest.routing.pages.order = {
      assets: { js: [], css: [] },
      render: "ssr",
      rendering: {
        component: "server",
        html: "partial",
        prerender: "partial",
        streaming: false,
        hydrate: "none",
      },
      ppr: {
        delivery: "merge",
        shell: { js: ["order-ppr-shell.js"], css: [] },
        regions: {
          details: {
            id: "details",
            assets: { js: ["order-details-ppr-region.js"], css: [] },
            cache: { revalidate: 60 },
          },
        },
      },
    };
    manifest.routing.routes.push({
      id: "order",
      path: "/orders/$orderId",
      pageId: "order",
    });
    let renderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "order-details-region": {
              kind: "ppr-region",
              owner: { pageId: "order", regionId: "details" },
              load: async () => ({
                default(ctx: ServerRenderContext) {
                  const pageUrl = ctx.pageUrl
                    ? new URL(ctx.pageUrl)
                    : undefined;
                  return `<p>${++renderCount}:${pageUrl?.pathname}${pageUrl?.search}</p>`;
                },
              }),
            },
          },
        }),
      },
    });

    const first = await app.request(
      "/__evjs/ppr/order/details?url=%2Forders%2F42%3Ftab%3Dopen",
    );
    const second = await app.request(
      "/__evjs/ppr/order/details?url=%2Forders%2F42%3Ftab%3Dopen",
    );
    const third = await app.request(
      "/__evjs/ppr/order/details?url=%2Forders%2F43%3Ftab%3Dopen",
    );
    const invalid = await app.request(
      "/__evjs/ppr/order/details?url=%2Fdashboard",
    );
    const missingUrl = await app.request("/__evjs/ppr/order/details");

    expect(first.status).toBe(200);
    expect(first.headers.get("x-evjs-cache")).toBe("MISS");
    expect(await first.text()).toBe("<p>1:/orders/42?tab=open</p>");
    expect(second.headers.get("x-evjs-cache")).toBe("HIT");
    expect(await second.text()).toBe("<p>1:/orders/42?tab=open</p>");
    expect(third.headers.get("x-evjs-cache")).toBe("MISS");
    expect(await third.text()).toBe("<p>2:/orders/43?tab=open</p>");
    expect(invalid.status).toBe(400);
    await expect(invalid.text()).resolves.toContain(
      'PPR region request url does not match page "order"',
    );
    expect(missingUrl.status).toBe(400);
    await expect(missingUrl.text()).resolves.toContain(
      'PPR region request url is required for page "order"',
    );
    expect(renderCount).toBe(2);
  });

  it("accepts MPA Document URLs for direct PPR region requests", async () => {
    const spaManifest = createManifest();
    spaManifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
        },
      },
    };
    configurePprRendering(spaManifest);
    const manifest = createMpaManifest(spaManifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-hero-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: (ctx: ServerRenderContext) =>
                  new URL(ctx.pageUrl ?? "https://example.com/").pathname,
              }),
            },
          },
        }),
      },
    });

    const response = await app.request(
      "/__evjs/ppr/dashboard/hero?url=%2Fdashboard.html",
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("/dashboard.html");
  });

  it("leaves PPR page responses with non-html media types unchanged", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
        },
      },
    };
    configurePprRendering(manifest);
    let regionRenderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-ppr-shell": {
              kind: "ppr-shell",
              owner: { pageId: "dashboard" },
              load: async () => ({
                default() {
                  return new Response(
                    '<main><div data-evjs-ppr-region="hero">fallback</div></main>',
                    {
                      headers: {
                        "Content-Type": "application/text/html",
                      },
                    },
                  );
                },
              }),
            },
            "dashboard-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: () => `<p>${++regionRenderCount}</p>`,
              }),
            },
          },
        }),
      },
    });

    const res = await app.request("/dashboard");
    const head = await app.request("/dashboard", { method: "HEAD" });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/text/html");
    expect(res.headers.get("Cache-Control")).toBeNull();
    expect(res.headers.get("x-evjs-ppr")).toBeNull();
    expect(await res.text()).toBe(
      '<main><div data-evjs-ppr-region="hero">fallback</div></main>',
    );
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Type")).toBe("application/text/html");
    expect(head.headers.get("Cache-Control")).toBeNull();
    expect(head.headers.get("x-evjs-ppr")).toBeNull();
    expect(await head.text()).toBe("");
    expect(regionRenderCount).toBe(0);
  });

  it("merges PPR regions into React Suspense fallback boundaries", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-ppr-shell": {
              kind: "ppr-shell",
              owner: { pageId: "dashboard" },
              load: async () => ({
                default() {
                  return [
                    "<main>",
                    "<h1>dashboard</h1>",
                    '<!--$!--><template data-msg="lazy"></template>',
                    "<div>fallback</div><!--/$-->",
                    "</main>",
                  ].join("");
                },
              }),
            },
            "dashboard-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: (ctx: ServerRenderContext) =>
                  `<p>${ctx.pageId}:${ctx.regionId}</p>`,
              }),
            },
          },
        }),
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-evjs-ppr")).toBe("merged");
    expect(await res.text()).toBe(
      "<main><h1>dashboard</h1><p>dashboard:hero</p></main>",
    );
  });

  it("streams PPR page shells and patches Suspense fallback boundaries", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "stream",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-ppr-shell": {
              kind: "ppr-shell",
              owner: { pageId: "dashboard" },
              load: async () => ({
                default() {
                  return new Response(
                    [
                      "<!doctype html><html><body><main>",
                      "<h1>dashboard</h1>",
                      '<!--$!--><template data-msg="lazy"></template>',
                      "<div>fallback</div><!--/$-->",
                      "</main></body></html>",
                    ].join(""),
                    {
                      headers: {
                        "Content-Type": "text/html",
                        "Content-Length": "12",
                        ETag: '"stale-stream"',
                      },
                    },
                  );
                },
              }),
            },
            "dashboard-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: (ctx: ServerRenderContext) =>
                  `<p>${ctx.pageId}:${ctx.regionId}</p>`,
              }),
            },
          },
        }),
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-evjs-ppr")).toBe("stream");
    expect(res.headers.get("Content-Length")).toBeNull();
    expect(res.headers.get("ETag")).toBeNull();
    const html = await res.text();
    expect(html).toContain("<div>fallback</div>");
    expect(html).toContain('data-evjs-ppr-stream-region="hero"');
    expect(html).toContain("dashboard:hero");
    expect(html).toContain("</body></html>");
  });

  it("redacts streamed PPR region failures in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const regionError = new Error("streamed region credential leaked");
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "stream",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render(ctx) {
          if (!ctx.regionId) {
            return [
              "<!doctype html><html><body><main>",
              '<div data-evjs-ppr-region="hero">fallback</div>',
              "</main></body></html>",
            ].join("");
          }

          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.error(regionError);
              },
            }),
            { headers: { "Content-Type": "text/html" } },
          );
        },
      },
    });

    const response = await app.request("/dashboard");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("x-evjs-ppr")).toBe("stream");
    expect(html).toContain("<!-- Internal server error -->");
    expect(html).not.toContain("streamed region credential leaked");
    expect(consoleError).toHaveBeenCalledWith(
      '[evjs] PPR region "hero" failed:',
      regionError,
    );
  });

  it("contains non-Error failures while consuming PPR response bodies", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    const shellFailure = "shell body credential leaked";
    const regionFailure = "region body credential leaked";
    const createFailingResponse = (reason: string, contentType: string) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(reason);
          },
        }),
        { headers: { "Content-Type": contentType } },
      );
    const shellApp = createApp({
      framework: {
        runtime: manifest,
        render(ctx) {
          return ctx.regionId
            ? "<p>unreachable</p>"
            : createFailingResponse(shellFailure, "text/html");
        },
      },
    });
    const regionApp = createApp({
      framework: {
        runtime: manifest,
        render(ctx) {
          return ctx.regionId
            ? createFailingResponse(regionFailure, "application/octet-stream")
            : "<p>shell</p>";
        },
      },
    });

    const shellResponse = await shellApp.request("/dashboard");
    const regionResponse = await regionApp.request(
      "/__evjs/ppr/dashboard/hero",
    );

    expect(shellResponse.status).toBe(500);
    await expect(shellResponse.text()).resolves.toBe("Internal server error");
    expect(regionResponse.status).toBe(500);
    await expect(regionResponse.text()).resolves.toBe("Internal server error");
    expect(consoleError).toHaveBeenCalledWith(
      "[evjs] PPR page response composition failed:",
      shellFailure,
    );
    expect(consoleError).toHaveBeenCalledWith(
      "[evjs] PPR region response failed:",
      regionFailure,
    );
  });

  it("derives merged PPR page cache headers from region revalidate policies", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
        inventory: {
          id: "inventory",
          assets: { js: ["dashboard-inventory-ppr-region.js"], css: [] },
          cache: { revalidate: 15 },
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-ppr-shell": {
              kind: "ppr-shell",
              owner: { pageId: "dashboard" },
              load: async () => ({
                default() {
                  return [
                    "<main>",
                    '<div data-evjs-ppr-region="hero">hero fallback</div>',
                    '<div data-evjs-ppr-region="inventory">inventory fallback</div>',
                    "</main>",
                  ].join("");
                },
              }),
            },
            "dashboard-hero-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: () => "<p>hero</p>",
              }),
            },
            "dashboard-inventory-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "inventory" },
              load: async () => ({
                default: () => "<p>inventory</p>",
              }),
            },
          },
        }),
      },
    });

    const res = await app.request("/dashboard");
    const head = await app.request("/dashboard", { method: "HEAD" });
    const personalized = await app.request("/dashboard", {
      headers: { Cookie: "session=user" },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("s-maxage=15");
    expect(res.headers.get("x-evjs-ppr")).toBe("merged");
    expect(await res.text()).toBe("<main><p>hero</p><p>inventory</p></main>");
    expect(head.status).toBe(200);
    expect(head.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await head.text()).toBe("");
    expect(personalized.status).toBe(200);
    expect(personalized.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("keeps merged PPR pages private when a region response is private", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-ppr-shell": {
              kind: "ppr-shell",
              owner: { pageId: "dashboard" },
              load: async () => ({
                default() {
                  return '<main><div data-evjs-ppr-region="hero">fallback</div></main>';
                },
              }),
            },
            "dashboard-hero-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default() {
                  return new Response("<p>private hero</p>", {
                    headers: {
                      "Cache-Control": "private, max-age=5",
                      "Content-Type": "text/html",
                    },
                  });
                },
              }),
            },
          },
        }),
      },
    });

    const response = await app.request("/dashboard");

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Cache-Control")).not.toContain("s-maxage");
    await expect(response.text()).resolves.toBe(
      "<main><p>private hero</p></main>",
    );
  });

  it("sets no-store cache headers on PPR pages with dynamic regions", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
        },
      },
    };
    configurePprRendering(manifest);
    let regionRenderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-ppr-shell": {
              kind: "ppr-shell",
              owner: { pageId: "dashboard" },
              load: async () => ({
                default() {
                  return '<main><div data-evjs-ppr-region="hero">fallback</div></main>';
                },
              }),
            },
            "dashboard-hero-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: () => `<p>${++regionRenderCount}</p>`,
              }),
            },
          },
        }),
      },
    });

    const page = await app.request("/dashboard");
    const head = await app.request("/dashboard", { method: "HEAD" });

    expect(page.status).toBe(200);
    expect(page.headers.get("Cache-Control")).toBe("private, no-store");
    expect(page.headers.get("x-evjs-ppr")).toBe("merged");
    expect(await page.text()).toBe("<main><p>1</p></main>");
    expect(head.status).toBe(200);
    expect(head.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await head.text()).toBe("");
    expect(regionRenderCount).toBe(1);
  });

  it("preserves explicit PPR shell cache headers", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-ppr-shell": {
              kind: "ppr-shell",
              owner: { pageId: "dashboard" },
              load: async () => ({
                default() {
                  return new Response(
                    '<main><div data-evjs-ppr-region="hero">fallback</div></main>',
                    {
                      headers: {
                        "Cache-Control": "private, max-age=5",
                        "Content-Type": "text/html; charset=utf-8",
                      },
                    },
                  );
                },
              }),
            },
            "dashboard-hero-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: () => "<p>hero</p>",
              }),
            },
          },
        }),
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=5");
    expect(await res.text()).toBe("<main><p>hero</p></main>");
  });

  it("keeps PPR pages private when the shell sets a cookie", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-ppr-shell": {
              kind: "ppr-shell",
              owner: { pageId: "dashboard" },
              load: async () => ({
                default() {
                  return new Response(
                    '<main><div data-evjs-ppr-region="hero">fallback</div></main>',
                    {
                      headers: {
                        "Content-Type": "text/html; charset=utf-8",
                        "Set-Cookie": "session=shell; Path=/",
                      },
                    },
                  );
                },
              }),
            },
            "dashboard-hero-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: () => "<p>hero</p>",
              }),
            },
          },
        }),
      },
    });

    const response = await app.request("/dashboard");

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Set-Cookie")).toBe("session=shell; Path=/");
    await expect(response.text()).resolves.toBe("<main><p>hero</p></main>");
  });

  it("keeps streamed PPR pages private until region headers are known", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "stream",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
          cache: { revalidate: 30 },
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-ppr-shell": {
              kind: "ppr-shell",
              owner: { pageId: "dashboard" },
              load: async () => ({
                default() {
                  return [
                    "<!doctype html><html><body><main>",
                    '<div data-evjs-ppr-region="hero">fallback</div>',
                    "</main></body></html>",
                  ].join("");
                },
              }),
            },
            "dashboard-hero-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: () => "hero patch",
              }),
            },
          },
        }),
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("x-evjs-ppr")).toBe("stream");
    const html = await res.text();
    expect(html).toContain('data-evjs-ppr-stream-region="hero"');
    expect(html).toContain("hero patch");
  });

  it("adds stale-while-revalidate to PPR page cache headers when configured", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
          cache: { revalidate: 45 },
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        ppr: { staleWhileRevalidate: 10 },
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-ppr-shell": {
              kind: "ppr-shell",
              owner: { pageId: "dashboard" },
              load: async () => ({
                default() {
                  return '<main><div data-evjs-ppr-region="hero">fallback</div></main>';
                },
              }),
            },
            "dashboard-hero-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: () => "<p>hero</p>",
              }),
            },
          },
        }),
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(
      "s-maxage=45, stale-while-revalidate=10",
    );
    expect(await res.text()).toBe("<main><p>hero</p></main>");
  });

  it("normalizes PPR region document responses into fragments", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
          cache: "no-store",
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-hero-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: () => ({
                  html: [
                    "<!doctype html>",
                    "<html><body>",
                    '<div id="app"><section><div>Hero fragment</div></section></div>',
                    '<script src="/region.js"></script>',
                    "</body></html>",
                  ].join(""),
                }),
              }),
            },
          },
        }),
      },
    });

    const region = await app.request("/__evjs/ppr/dashboard/hero");

    expect(region.status).toBe(200);
    expect(region.headers.get("x-evjs-page")).toBe("dashboard");
    expect(region.headers.get("x-evjs-ppr-region")).toBe("hero");
    expect(await region.text()).toBe(
      "<section><div>Hero fragment</div></section>",
    );
  });

  it("leaves PPR region responses with non-html media types unchanged", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
          cache: "no-store",
        },
      },
    };
    configurePprRendering(manifest);
    const body = [
      "<!doctype html>",
      "<html><body>",
      '<div id="app"><section><div>Hero fragment</div></section></div>',
      "</body></html>",
    ].join("");
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-hero-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: () =>
                  new Response(body, {
                    headers: {
                      "Content-Type": "application/text/html",
                    },
                  }),
              }),
            },
          },
        }),
      },
    });

    const region = await app.request("/__evjs/ppr/dashboard/hero");

    expect(region.status).toBe(200);
    expect(region.headers.get("Content-Type")).toBe("application/text/html");
    expect(region.headers.get("x-evjs-page")).toBe("dashboard");
    expect(region.headers.get("x-evjs-ppr-region")).toBe("hero");
    expect(await region.text()).toBe(body);
  });

  it("skips non-html PPR regions during merged page composition", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
          cache: "no-store",
        },
      },
    };
    configurePprRendering(manifest);
    let regionRenderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-ppr-shell": {
              kind: "ppr-shell",
              owner: { pageId: "dashboard" },
              load: async () => ({
                default() {
                  return '<main><div data-evjs-ppr-region="hero">fallback</div></main>';
                },
              }),
            },
            "dashboard-hero-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: () => Response.json({ region: ++regionRenderCount }),
              }),
            },
          },
        }),
      },
    });

    const page = await app.request("/dashboard");
    const region = await app.request("/__evjs/ppr/dashboard/hero");

    expect(page.status).toBe(200);
    expect(page.headers.get("x-evjs-ppr")).toBeNull();
    expect(await page.text()).toBe(
      '<main><div data-evjs-ppr-region="hero">fallback</div></main>',
    );
    expect(region.status).toBe(200);
    expect(region.headers.get("Content-Type")).toContain("application/json");
    expect(await region.json()).toEqual({ region: 2 });
    expect(regionRenderCount).toBe(2);
  });

  it("skips non-html PPR regions during streamed page composition", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "stream",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
          cache: "no-store",
        },
      },
    };
    configurePprRendering(manifest);
    let regionRenderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-ppr-shell": {
              kind: "ppr-shell",
              owner: { pageId: "dashboard" },
              load: async () => ({
                default() {
                  return [
                    "<!doctype html><html><body><main>",
                    '<div data-evjs-ppr-region="hero">fallback</div>',
                    "</main></body></html>",
                  ].join("");
                },
              }),
            },
            "dashboard-hero-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: () => Response.json({ region: ++regionRenderCount }),
              }),
            },
          },
        }),
      },
    });

    const page = await app.request("/dashboard");

    expect(page.status).toBe(200);
    expect(page.headers.get("x-evjs-ppr")).toBe("stream");
    const html = await page.text();
    expect(html).toContain('<div data-evjs-ppr-region="hero">fallback</div>');
    expect(html).not.toContain('data-evjs-ppr-stream-region="hero"');
    expect(html).not.toContain('"region"');
    expect(html).toContain("</body></html>");
    expect(regionRenderCount).toBe(1);
  });

  it("requires exact PPR region endpoint paths", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
        },
      },
    };
    configurePprRendering(manifest);
    let renderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-hero-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: () => {
                  renderCount += 1;
                  return "<p>hero</p>";
                },
              }),
            },
          },
        }),
      },
    });

    const trailingSlash = await app.request("/__evjs/ppr/dashboard/hero/");
    expect(trailingSlash.status).toBe(200);
    expect(renderCount).toBe(1);

    const repeatedTrailingSlash = await app.request(
      "/__evjs/ppr/dashboard/hero//",
    );
    expect(repeatedTrailingSlash.status).toBe(404);
    expect(renderCount).toBe(1);

    const emptySegment = await app.request("/__evjs/ppr/dashboard//hero");
    expect(emptySegment.status).toBe(404);
    expect(renderCount).toBe(1);

    const extraSegment = await app.request("/__evjs/ppr/dashboard/hero/extra");
    expect(extraSegment.status).toBe(404);
    expect(renderCount).toBe(1);

    const invalidEncoding = await app.request("/__evjs/ppr/dashboard/%E0%A4%A");
    expect(invalidEncoding.status).toBe(400);
    await expect(invalidEncoding.text()).resolves.toContain(
      "PPR region request path contains invalid URL encoding",
    );
    expect(renderCount).toBe(1);

    const encodedSeparator = await app.request(
      "/__evjs/ppr/dashboard/hero%2Fextra",
    );
    expect(encodedSeparator.status).toBe(400);
    await expect(encodedSeparator.text()).resolves.toContain(
      "PPR region request region path segment must not contain separators",
    );
    expect(renderCount).toBe(1);

    const encodedWhitespace = await app.request(
      "/__evjs/ppr/dash%20board/hero",
    );
    expect(encodedWhitespace.status).toBe(400);
    await expect(encodedWhitespace.text()).resolves.toContain(
      "PPR region request page path segment must not contain separators",
    );
    expect(renderCount).toBe(1);

    const invalidPageId = await app.request("/__evjs/ppr/dash.board/hero");
    expect(invalidPageId.status).toBe(400);
    await expect(invalidPageId.text()).resolves.toContain(
      "PPR region request page path segment must contain only letters, numbers, underscores, or hyphens",
    );
    expect(renderCount).toBe(1);

    const invalidRegionId = await app.request("/__evjs/ppr/dashboard/hero.v1");
    expect(invalidRegionId.status).toBe(400);
    await expect(invalidRegionId.text()).resolves.toContain(
      "PPR region request region path segment must contain only letters, numbers, underscores, or hyphens",
    );
    expect(renderCount).toBe(1);
  });

  it("returns 405 for unsupported PPR region methods", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
        },
      },
    };
    configurePprRendering(manifest);
    let renderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        render() {
          renderCount += 1;
          return "<p>should not render</p>";
        },
      },
    });

    const res = await app.request("/__evjs/ppr/dashboard/hero", {
      method: "POST",
    });

    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, HEAD");
    expect(res.headers.get("Content-Type")).toContain("text/plain");
    expect(await res.text()).toBe("Method Not Allowed");
    expect(renderCount).toBe(0);
  });

  it("reports PPR region render coordinator match exceptions with evjs context", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render: {
          match() {
            throw new Error("region match exploded");
          },
          render() {
            return "<p>unreachable</p>";
          },
        },
      },
    });

    const res = await app.request("/__evjs/ppr/dashboard/hero");
    expect(res.status).toBe(500);
    await expect(res.text()).resolves.toContain(
      "[evjs] PPR region render coordinator match failed: region match exploded",
    );

    const head = await app.request("/__evjs/ppr/dashboard/hero", {
      method: "HEAD",
    });
    expect(head.status).toBe(500);
    expect(await head.text()).toBe("");
  });

  it("reports PPR region render coordinator render exceptions with evjs context", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render: {
          render() {
            throw new Error("region render exploded");
          },
        },
      },
    });

    const res = await app.request("/__evjs/ppr/dashboard/hero");
    expect(res.status).toBe(500);
    await expect(res.text()).resolves.toContain(
      "[evjs] PPR region render coordinator render failed: region render exploded",
    );

    const head = await app.request("/__evjs/ppr/dashboard/hero", {
      method: "HEAD",
    });
    expect(head.status).toBe(500);
    expect(await head.text()).toBe("");
  });

  it("redacts PPR region render exceptions in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const renderError = new Error("region credential leaked");
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render() {
          throw renderError;
        },
      },
    });

    const response = await app.request("/__evjs/ppr/dashboard/hero");

    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toBe("Internal server error");
    expect(consoleError).toHaveBeenCalledWith(
      "[evjs] PPR region render coordinator render failed:",
      renderError,
    );
  });

  it("caches PPR regions with revalidate policy", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        inventory: {
          id: "inventory",
          assets: { js: ["dashboard-inventory-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    let renderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-inventory-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "inventory" },
              load: async () => ({
                default: () => `<p>${++renderCount}</p>`,
              }),
            },
          },
        }),
      },
    });

    const first = await app.request("/__evjs/ppr/dashboard/inventory");
    const second = await app.request("/__evjs/ppr/dashboard/inventory");

    expect(first.headers.get("Cache-Control")).toBe("s-maxage=60");
    expect(first.headers.get("x-evjs-cache")).toBe("MISS");
    expect(await first.text()).toBe("<p>1</p>");
    expect(second.headers.get("x-evjs-cache")).toBe("HIT");
    expect(await second.text()).toBe("<p>1</p>");
    expect(renderCount).toBe(1);
  });

  it("evicts the least recently used built-in PPR cache entry", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        inventory: {
          id: "inventory",
          assets: { js: ["dashboard-inventory-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    let renderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        ppr: { maxRegionCacheEntries: 2 },
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-inventory-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "inventory" },
              load: async () => ({
                default: () => `<p>${++renderCount}</p>`,
              }),
            },
          },
        }),
      },
    });
    const regionUrl = (view: string) =>
      `/__evjs/ppr/dashboard/inventory?url=${encodeURIComponent(
        `/dashboard?view=${view}`,
      )}`;

    const first = await app.request(regionUrl("first"));
    const second = await app.request(regionUrl("second"));
    const promotedFirst = await app.request(regionUrl("first"));
    const third = await app.request(regionUrl("third"));
    const evictedSecond = await app.request(regionUrl("second"));

    expect(first.headers.get("x-evjs-cache")).toBe("MISS");
    await expect(first.text()).resolves.toBe("<p>1</p>");
    expect(second.headers.get("x-evjs-cache")).toBe("MISS");
    await expect(second.text()).resolves.toBe("<p>2</p>");
    expect(promotedFirst.headers.get("x-evjs-cache")).toBe("HIT");
    await expect(promotedFirst.text()).resolves.toBe("<p>1</p>");
    expect(third.headers.get("x-evjs-cache")).toBe("MISS");
    await expect(third.text()).resolves.toBe("<p>3</p>");
    expect(evictedSecond.headers.get("x-evjs-cache")).toBe("MISS");
    await expect(evictedSecond.text()).resolves.toBe("<p>4</p>");
    expect(renderCount).toBe(4);
  });

  it("isolates cached PPR regions by request origin", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        inventory: {
          id: "inventory",
          assets: { js: ["dashboard-inventory-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    let renderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-inventory-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "inventory" },
              load: async () => ({
                default(ctx: ServerRenderContext) {
                  renderCount += 1;
                  return `<p>${new URL(ctx.request.url).origin}</p>`;
                },
              }),
            },
          },
        }),
      },
    });

    const tenantA = await app.request(
      "https://tenant-a.test/__evjs/ppr/dashboard/inventory",
    );
    const tenantB = await app.request(
      "https://tenant-b.test/__evjs/ppr/dashboard/inventory",
    );
    const tenantAHit = await app.request(
      "https://tenant-a.test/__evjs/ppr/dashboard/inventory",
    );

    expect(tenantA.headers.get("x-evjs-cache")).toBe("MISS");
    expect(await tenantA.text()).toBe("<p>https://tenant-a.test</p>");
    expect(tenantB.headers.get("x-evjs-cache")).toBe("MISS");
    expect(await tenantB.text()).toBe("<p>https://tenant-b.test</p>");
    expect(tenantAHit.headers.get("x-evjs-cache")).toBe("HIT");
    expect(await tenantAHit.text()).toBe("<p>https://tenant-a.test</p>");
    expect(renderCount).toBe(2);
  });

  it("bypasses shared PPR cache for Cookie and Authorization requests", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        inventory: {
          id: "inventory",
          assets: { js: ["dashboard-inventory-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    const entries = new Map<string, PprRegionCacheEntry>();
    const regionCache = {
      get: vi.fn((key: string) => entries.get(key)),
      set: vi.fn((key: string, entry: PprRegionCacheEntry) => {
        entries.set(key, entry);
      }),
    };
    let renderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        ppr: { regionCache },
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-inventory-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "inventory" },
              load: async () => ({
                default(ctx: ServerRenderContext) {
                  renderCount += 1;
                  const cookie = ctx.request.headers.get("Cookie");
                  const authorization =
                    ctx.request.headers.get("Authorization");
                  const identity = cookie ?? authorization ?? "anonymous";
                  const headers = new Headers({
                    "Content-Type": "text/html",
                  });
                  if (cookie) {
                    headers.set(
                      "Set-Cookie",
                      `seen=${encodeURIComponent(cookie)}; Path=/`,
                    );
                  }
                  return new Response(`<p>${renderCount}:${identity}</p>`, {
                    headers,
                  });
                },
              }),
            },
          },
        }),
      },
    });

    const publicMiss = await app.request("/__evjs/ppr/dashboard/inventory");
    const userA = await app.request("/__evjs/ppr/dashboard/inventory", {
      headers: { Cookie: "user=A" },
    });
    const userB = await app.request("/__evjs/ppr/dashboard/inventory", {
      headers: { Cookie: "user=B" },
    });
    const authorized = await app.request("/__evjs/ppr/dashboard/inventory", {
      headers: { Authorization: "Bearer secret" },
    });
    const publicHit = await app.request("/__evjs/ppr/dashboard/inventory");

    expect(publicMiss.headers.get("x-evjs-cache")).toBe("MISS");
    await expect(publicMiss.text()).resolves.toBe("<p>1:anonymous</p>");
    expect(userA.headers.get("x-evjs-cache")).toBeNull();
    expect(userA.headers.get("Cache-Control")).toBe("private, no-store");
    expect(userA.headers.get("Set-Cookie")).toBe("seen=user%3DA; Path=/");
    await expect(userA.text()).resolves.toBe("<p>2:user=A</p>");
    expect(userB.headers.get("x-evjs-cache")).toBeNull();
    expect(userB.headers.get("Cache-Control")).toBe("private, no-store");
    expect(userB.headers.get("Set-Cookie")).toBe("seen=user%3DB; Path=/");
    await expect(userB.text()).resolves.toBe("<p>3:user=B</p>");
    expect(authorized.headers.get("x-evjs-cache")).toBeNull();
    expect(authorized.headers.get("Cache-Control")).toBe("private, no-store");
    await expect(authorized.text()).resolves.toBe("<p>4:Bearer secret</p>");
    expect(publicHit.headers.get("x-evjs-cache")).toBe("HIT");
    await expect(publicHit.text()).resolves.toBe("<p>1:anonymous</p>");
    expect(regionCache.get).toHaveBeenCalledTimes(2);
    expect(regionCache.set).toHaveBeenCalledTimes(1);
    expect(renderCount).toBe(4);
  });

  it("does not store PPR responses that forbid shared caching", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        inventory: {
          id: "inventory",
          assets: { js: ["dashboard-inventory-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    const regionCache = {
      get: vi.fn(() => undefined),
      set: vi.fn(),
    };
    const restrictedHeaders: Array<Record<string, string>> = [
      { "Set-Cookie": "session=first; Path=/" },
      { "Cache-Control": "PRIVATE, max-age=5" },
      { "Cache-Control": "No-Store" },
      { "Cache-Control": "No-Cache" },
      { "Cache-Control": "public, max-age=0" },
      { Vary: "*" },
      { Vary: "Accept-Language" },
      { Pragma: "no-cache" },
    ];
    let renderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        ppr: { regionCache },
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-inventory-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "inventory" },
              load: async () => ({
                default() {
                  renderCount += 1;
                  const headers = new Headers({
                    "Content-Type": "text/html",
                    ...restrictedHeaders[renderCount - 1],
                  });
                  return new Response(`<p>${renderCount}</p>`, { headers });
                },
              }),
            },
          },
        }),
      },
    });

    const setCookie = await app.request("/__evjs/ppr/dashboard/inventory");
    const privateResponse = await app.request(
      "/__evjs/ppr/dashboard/inventory",
    );
    const noStore = await app.request("/__evjs/ppr/dashboard/inventory");
    const noCache = await app.request("/__evjs/ppr/dashboard/inventory");
    const zeroFreshness = await app.request("/__evjs/ppr/dashboard/inventory");
    const varyAll = await app.request("/__evjs/ppr/dashboard/inventory");
    const varyHeader = await app.request("/__evjs/ppr/dashboard/inventory");
    const legacyNoCache = await app.request("/__evjs/ppr/dashboard/inventory");

    expect(setCookie.headers.get("Set-Cookie")).toBe("session=first; Path=/");
    expect(setCookie.headers.get("Cache-Control")).toBe("private, no-store");
    expect(setCookie.headers.get("x-evjs-cache")).toBeNull();
    await expect(setCookie.text()).resolves.toBe("<p>1</p>");
    expect(privateResponse.headers.get("Cache-Control")).toBe(
      "PRIVATE, max-age=5",
    );
    expect(privateResponse.headers.get("x-evjs-cache")).toBeNull();
    await expect(privateResponse.text()).resolves.toBe("<p>2</p>");
    expect(noStore.headers.get("Cache-Control")).toBe("No-Store");
    expect(noStore.headers.get("x-evjs-cache")).toBeNull();
    await expect(noStore.text()).resolves.toBe("<p>3</p>");
    for (const [index, response] of [
      noCache,
      zeroFreshness,
      varyAll,
      varyHeader,
      legacyNoCache,
    ].entries()) {
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(response.headers.get("x-evjs-cache")).toBeNull();
      await expect(response.text()).resolves.toBe(`<p>${index + 4}</p>`);
    }
    expect(varyAll.headers.get("Vary")).toBe("*");
    expect(varyHeader.headers.get("Vary")).toBe("Accept-Language");
    expect(legacyNoCache.headers.get("Pragma")).toBe("no-cache");
    expect(regionCache.get).toHaveBeenCalledTimes(restrictedHeaders.length);
    expect(regionCache.set).not.toHaveBeenCalled();
  });

  it("rejects private entries returned by a PPR cache provider", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        inventory: {
          id: "inventory",
          assets: { js: ["dashboard-inventory-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    const encoder = new TextEncoder();
    let entry: PprRegionCacheEntry | undefined = {
      expiresAt: Date.now() + 60_000,
      status: 200,
      statusText: "",
      headers: [
        ["cache-control", "private, no-store"],
        ["content-type", "text/html; charset=utf-8"],
        ["set-cookie", "session=user-a; Path=/"],
      ],
      body: encoder.encode("<p>user-a</p>").buffer,
    };
    const regionCache = {
      get: vi.fn(() => entry),
      set: vi.fn((_key: string, nextEntry: PprRegionCacheEntry) => {
        entry = nextEntry;
      }),
      delete: vi.fn(() => {
        entry = undefined;
      }),
    };
    const app = createApp({
      framework: {
        runtime: manifest,
        ppr: { regionCache },
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-inventory-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "inventory" },
              load: async () => ({
                default: () => "<p>fresh</p>",
              }),
            },
          },
        }),
      },
    });

    const response = await app.request("/__evjs/ppr/dashboard/inventory");

    expect(response.headers.get("x-evjs-cache")).toBe("MISS");
    expect(response.headers.get("Cache-Control")).toBe("s-maxage=60");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    await expect(response.text()).resolves.toBe("<p>fresh</p>");
    expect(regionCache.delete).toHaveBeenCalledTimes(1);
    expect(regionCache.set).toHaveBeenCalledTimes(1);
  });

  it("uses a custom PPR region cache when provided", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        inventory: {
          id: "inventory",
          assets: { js: ["dashboard-inventory-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    const entries = new Map<string, PprRegionCacheEntry>();
    const regionCache = {
      get: vi.fn((key: string) => entries.get(key)),
      set: vi.fn((key: string, entry: PprRegionCacheEntry) => {
        entries.set(key, entry);
      }),
    };
    let renderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        ppr: { maxRegionCacheEntries: 1, regionCache },
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-inventory-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "inventory" },
              load: async () => ({
                default: () => `<p>${++renderCount}</p>`,
              }),
            },
          },
        }),
      },
    });

    const first = await app.request(
      "/__evjs/ppr/dashboard/inventory?url=%2Fdashboard%3Fview%3Dfirst",
    );
    const second = await app.request(
      "/__evjs/ppr/dashboard/inventory?url=%2Fdashboard%3Fview%3Dsecond",
    );
    const firstHit = await app.request(
      "/__evjs/ppr/dashboard/inventory?url=%2Fdashboard%3Fview%3Dfirst",
    );

    expect(first.headers.get("x-evjs-cache")).toBe("MISS");
    expect(await first.text()).toBe("<p>1</p>");
    expect(second.headers.get("x-evjs-cache")).toBe("MISS");
    expect(await second.text()).toBe("<p>2</p>");
    expect(firstHit.headers.get("x-evjs-cache")).toBe("HIT");
    expect(await firstHit.text()).toBe("<p>1</p>");
    expect(entries.size).toBe(2);
    expect(renderCount).toBe(2);
    expect(regionCache.get).toHaveBeenCalledTimes(3);
    expect(regionCache.set).toHaveBeenCalledTimes(2);
  });

  it("serves stale PPR regions while refreshing the cache", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        inventory: {
          id: "inventory",
          assets: { js: ["dashboard-inventory-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    const encoder = new TextEncoder();
    let entry: PprRegionCacheEntry | undefined = {
      expiresAt: Date.now() - 1_000,
      staleUntil: Date.now() + 60_000,
      status: 200,
      statusText: "",
      headers: [
        ["cache-control", "s-maxage=60, stale-while-revalidate=30"],
        ["content-type", "text/html; charset=utf-8"],
      ],
      body: encoder.encode("<p>stale</p>").buffer,
    };
    let resolveUpdated!: (entry: PprRegionCacheEntry) => void;
    const updated = new Promise<PprRegionCacheEntry>((resolve) => {
      resolveUpdated = resolve;
    });
    const regionCache = {
      get: vi.fn(() => entry),
      set: vi.fn((_key: string, nextEntry: PprRegionCacheEntry) => {
        entry = nextEntry;
        resolveUpdated(nextEntry);
      }),
      delete: vi.fn(() => {
        entry = undefined;
      }),
    };
    let renderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        ppr: { regionCache, staleWhileRevalidate: 30 },
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-inventory-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "inventory" },
              load: async () => ({
                default: () => `<p>fresh-${++renderCount}</p>`,
              }),
            },
          },
        }),
      },
    });

    const stale = await app.request("/__evjs/ppr/dashboard/inventory");

    expect(stale.headers.get("x-evjs-cache")).toBe("STALE");
    expect(await stale.text()).toBe("<p>stale</p>");
    const refreshed = await updated;
    expect(new TextDecoder().decode(refreshed.body)).toBe("<p>fresh-1</p>");

    const fresh = await app.request("/__evjs/ppr/dashboard/inventory");

    expect(fresh.headers.get("x-evjs-cache")).toBe("HIT");
    expect(await fresh.text()).toBe("<p>fresh-1</p>");
    expect(regionCache.delete).not.toHaveBeenCalled();
    expect(regionCache.set).toHaveBeenCalledTimes(1);
    expect(renderCount).toBe(1);
  });

  it("renders PPR regions when the custom cache provider fails", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        inventory: {
          id: "inventory",
          assets: { js: ["dashboard-inventory-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    const regionCache = {
      get: vi.fn(() => {
        throw new Error("read unavailable");
      }),
      set: vi.fn(() => {
        throw new Error("write unavailable");
      }),
    };
    const app = createApp({
      framework: {
        runtime: manifest,
        ppr: { regionCache },
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-inventory-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "inventory" },
              load: async () => ({
                default: () => "<p>fresh</p>",
              }),
            },
          },
        }),
      },
    });

    try {
      const response = await app.request("/__evjs/ppr/dashboard/inventory");

      expect(response.headers.get("x-evjs-cache")).toBe("MISS");
      expect(await response.text()).toBe("<p>fresh</p>");
      expect(regionCache.get).toHaveBeenCalledTimes(1);
      expect(regionCache.set).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledTimes(2);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("does not populate PPR region cache from HEAD misses", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        inventory: {
          id: "inventory",
          assets: { js: ["dashboard-inventory-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    let renderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-inventory-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "inventory" },
              load: async () => ({
                default: (ctx: ServerRenderContext) =>
                  `<p>${ctx.request.method}:${++renderCount}</p>`,
              }),
            },
          },
        }),
      },
    });

    const head = await app.request("/__evjs/ppr/dashboard/inventory", {
      method: "HEAD",
    });
    const firstGet = await app.request("/__evjs/ppr/dashboard/inventory");
    const secondGet = await app.request("/__evjs/ppr/dashboard/inventory");

    expect(head.status).toBe(200);
    expect(head.headers.get("Cache-Control")).toBe("s-maxage=60");
    expect(head.headers.get("x-evjs-cache")).toBe("MISS");
    expect(await head.text()).toBe("");
    expect(firstGet.headers.get("x-evjs-cache")).toBe("MISS");
    expect(await firstGet.text()).toBe("<p>GET:2</p>");
    expect(secondGet.headers.get("x-evjs-cache")).toBe("HIT");
    expect(await secondGet.text()).toBe("<p>GET:2</p>");
    expect(renderCount).toBe(2);
  });

  it("serves cached PPR region HEAD requests without rerendering", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        inventory: {
          id: "inventory",
          assets: { js: ["dashboard-inventory-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    let renderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-inventory-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "inventory" },
              load: async () => ({
                default: () => `<p>${++renderCount}</p>`,
              }),
            },
          },
        }),
      },
    });

    const warm = await app.request("/__evjs/ppr/dashboard/inventory");
    const head = await app.request("/__evjs/ppr/dashboard/inventory", {
      method: "HEAD",
    });
    const cached = await app.request("/__evjs/ppr/dashboard/inventory");

    expect(warm.headers.get("x-evjs-cache")).toBe("MISS");
    expect(await warm.text()).toBe("<p>1</p>");
    expect(head.headers.get("Cache-Control")).toBe("s-maxage=60");
    expect(head.headers.get("x-evjs-cache")).toBe("HIT");
    expect(await head.text()).toBe("");
    expect(cached.headers.get("x-evjs-cache")).toBe("HIT");
    expect(await cached.text()).toBe("<p>1</p>");
    expect(renderCount).toBe(1);
  });

  it("does not cache no-store PPR regions", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
          cache: "no-store",
        },
      },
    };
    configurePprRendering(manifest);
    let renderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-hero-region": {
              kind: "ppr-region",
              owner: { pageId: "dashboard", regionId: "hero" },
              load: async () => ({
                default: () => `<p>${++renderCount}</p>`,
              }),
            },
          },
        }),
      },
    });

    const first = await app.request("/__evjs/ppr/dashboard/hero");
    const second = await app.request("/__evjs/ppr/dashboard/hero");

    expect(first.headers.get("Cache-Control")).toBe("no-store");
    expect(await first.text()).toBe("<p>1</p>");
    expect(await second.text()).toBe("<p>2</p>");
    expect(renderCount).toBe(2);
  });

  it("rejects invalid PPR region revalidate policies", () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        zero: {
          id: "zero",
          assets: { js: ["dashboard-zero-ppr-region.js"], css: [] },
          cache: { revalidate: 0 } as never,
        },
        fractional: {
          id: "fractional",
          assets: { js: ["dashboard-fractional-ppr-region.js"], css: [] },
          cache: { revalidate: 1.5 } as never,
        },
      },
    };
    configurePprRendering(manifest);

    expect(() => createApp({ framework: { runtime: manifest } })).toThrow(
      "[evjs] createApp() framework.runtime.routing.pages.dashboard.ppr.regions.zero.cache.revalidate must be a positive integer number of seconds.",
    );
  });

  it("reports renderer modules that are not server render handlers", async () => {
    const manifest = createManifest();
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createModuleRenderCoordinator({
          renderers: {
            "dashboard-server": {
              kind: "page-server",
              owner: { pageId: "dashboard" },
              load: async () => ({ default: "not-callable" }),
            },
          },
        }),
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(501);
    expect(res.headers.get("Content-Type")).toContain("text/plain");
    expect(await res.text()).toContain(
      'Server renderer "dashboard-server" must export render(ctx) or default(ctx)',
    );
  });

  it("reports unmatched module render coordinators as plain text", async () => {
    const manifest = createManifest();
    const coordinator = createModuleRenderCoordinator({
      renderers: {},
    });
    const ctx: ServerRenderContext = {
      request: new Request("https://example.com/dashboard"),
      runtime: manifest,
      route: manifest.routing.routes[0],
      page: manifest.routing.pages.dashboard,
      pageId: "dashboard",
    };

    const res = await coordinator.render(ctx);

    expect(res).toBeInstanceOf(Response);
    if (!(res instanceof Response)) return;
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toContain("text/plain");
    expect(await res.text()).toBe(
      "No framework server renderer matched request",
    );
  });

  it("rejects invalid framework render coordinator options", () => {
    const manifest = createManifest();

    expect(() => createModuleRenderCoordinator(null as never)).toThrow(
      "[evjs] createModuleRenderCoordinator() options must be an object.",
    );
    expect(() =>
      createModuleRenderCoordinator({ renderers: [] as never }),
    ).toThrow(
      "[evjs] createModuleRenderCoordinator() renderers must be an object.",
    );
    expect(() =>
      createModuleRenderCoordinator({
        renderers: {
          dashboard: null,
        },
      } as never),
    ).toThrow(
      "[evjs] createModuleRenderCoordinator() renderers.dashboard must be a renderer entry.",
    );
    expect(() =>
      createModuleRenderCoordinator({
        renderers: {
          dashboard: { kind: "page-server", load: "load" },
        },
      } as never),
    ).toThrow(
      "[evjs] createModuleRenderCoordinator() renderers.dashboard.load must be a function.",
    );
    expect(() =>
      createModuleRenderCoordinator({
        renderers: {},
        renderModule: "render",
      } as never),
    ).toThrow(
      "[evjs] createModuleRenderCoordinator() renderModule must be a function.",
    );
    expect(() =>
      createModuleRenderCoordinator({
        renderers: {},
        fallback: "render",
      } as never),
    ).toThrow(
      "[evjs] createModuleRenderCoordinator() fallback must be a render function or coordinator object.",
    );

    expect(() => createFrameworkRenderCoordinator(null as never)).toThrow(
      "[evjs] createFrameworkRenderCoordinator() options must be an object.",
    );
    expect(() =>
      createFrameworkRenderCoordinator({ runtime: null } as never),
    ).toThrow(
      "[evjs] createFrameworkRenderCoordinator() runtime must be an object.",
    );
    expect(() =>
      createFrameworkRenderCoordinator({
        runtime: { ...manifest, version: 2 },
        loadModule: async () => ({}),
      } as never),
    ).toThrow(
      "[evjs] createFrameworkRenderCoordinator() runtime.version must be 1.",
    );
    expect(() =>
      createFrameworkRenderCoordinator({
        runtime: {
          ...manifest,
          routing: { ...manifest.routing, routes: {} },
        },
        loadModule: async () => ({}),
      } as never),
    ).toThrow(
      "[evjs] createFrameworkRenderCoordinator() runtime.routing.routes must be an array.",
    );
    expect(() =>
      createFrameworkRenderCoordinator({
        runtime: {
          ...manifest,
          server: { renderers: [] },
        },
        loadModule: async () => ({}),
      } as never),
    ).toThrow(
      "[evjs] createFrameworkRenderCoordinator() runtime.server.renderers must be an object.",
    );
    expect(() =>
      createFrameworkRenderCoordinator({
        runtime: manifest,
        loadModule: "load",
      } as never),
    ).toThrow(
      "[evjs] createFrameworkRenderCoordinator() loadModule must be a function.",
    );
    expect(() =>
      createFrameworkRenderCoordinator({
        runtime: manifest,
        loadModule: async () => ({}),
        fallback: "render",
      } as never),
    ).toThrow(
      "[evjs] createFrameworkRenderCoordinator() fallback must be a render function or coordinator object.",
    );
  });

  it("loads renderer modules from runtime assets", async () => {
    const manifest = createManifest();
    manifest.server = {
      renderers: {
        "dashboard-server": {
          kind: "page-server",
          owner: { pageId: "dashboard" },
          assets: { js: ["dashboard-server.js"], css: [] },
        },
      },
    };
    const app = createApp({
      framework: {
        runtime: manifest,
        render: createFrameworkRenderCoordinator({
          runtime: manifest,
          async loadModule(asset) {
            expect(asset).toBe("dashboard-server.js");
            return {
              render(ctx: ServerRenderContext) {
                return `<h1>${ctx.pageId}:manifest</h1>`;
              },
            };
          },
        }),
      },
    });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<h1>dashboard:manifest</h1>");
  });

  it("creates an explicit React framework server from runtime runtime globals", async () => {
    const manifest = createManifest();
    manifest.server = {
      renderers: {
        "dashboard-server": {
          kind: "page-server",
          owner: { pageId: "dashboard" },
          assets: { js: ["dashboard-server.js"], css: [] },
        },
      },
    };
    vi.stubGlobal("__EVJS_FRAMEWORK_RUNTIME__", manifest);
    vi.stubGlobal("__EVJS_SERVER_MODULE_LOADER__", async (asset: string) => {
      expect(asset).toBe("dashboard-server.js");
      return {
        default({ pageId }: { pageId?: string }) {
          return `Page ${pageId}`;
        },
      };
    });

    const framework = createReactFrameworkServer();
    if (!framework) throw new Error("Expected framework options");
    const app = createApp({ framework });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<div id="app">Page dashboard</div>');
  });

  it("reports missing React framework module loaders as plain text", async () => {
    const manifest = createManifest();
    vi.stubGlobal("__EVJS_FRAMEWORK_RUNTIME__", manifest);

    const framework = createReactFrameworkServer();
    if (!framework) throw new Error("Expected framework options");
    const app = createApp({ framework });

    const res = await app.request("/dashboard");

    expect(res.status).toBe(501);
    expect(res.headers.get("Content-Type")).toContain("text/plain");
    await expect(res.text()).resolves.toBe(
      "[evjs] Server renderer module loader is not configured.",
    );
  });

  it("rejects invalid React framework server options", () => {
    const manifest = createManifest();

    expect(() => createReactFrameworkServer(null as never)).toThrow(
      "[evjs] createReactFrameworkServer() options must be an object.",
    );
    expect(() =>
      createReactFrameworkServer({ runtime: null as never }),
    ).toThrow("[evjs] createReactFrameworkServer() runtime must be an object.");
    expect(() =>
      createReactFrameworkServer({
        runtime: { ...manifest, runtime: null } as never,
      }),
    ).toThrow(
      "[evjs] createReactFrameworkServer() runtime.runtime must be an object.",
    );
    expect(() =>
      createReactFrameworkServer({
        runtime: { ...manifest, version: 2 } as never,
      }),
    ).toThrow("[evjs] createReactFrameworkServer() runtime.version must be 1.");
    expect(() =>
      createReactFrameworkServer({
        runtime: {
          ...manifest,
          routing: { ...manifest.routing, pages: null },
        } as never,
      }),
    ).toThrow(
      "[evjs] createReactFrameworkServer() runtime.routing.pages must be an object.",
    );
    expect(() =>
      createReactFrameworkServer({
        runtime: {
          ...manifest,
          routing: { ...manifest.routing, routes: {} },
        } as never,
      }),
    ).toThrow(
      "[evjs] createReactFrameworkServer() runtime.routing.routes must be an array.",
    );
    expect(() =>
      createReactFrameworkServer({
        runtime: {
          ...manifest,
          runtime: {
            ...manifest.runtime,
            transport: { baseUrl: "https://api.example.com " },
          },
        } as never,
      }),
    ).toThrow(
      "[evjs] createReactFrameworkServer() runtime.runtime.transport.baseUrl must not contain leading or trailing whitespace.",
    );
    expect(() =>
      createReactFrameworkServer({
        runtime: {
          ...manifest,
          server: { renderers: [] },
        } as never,
      }),
    ).toThrow(
      "[evjs] createReactFrameworkServer() runtime.server.renderers must be an object.",
    );
    expect(() =>
      createReactFrameworkServer({
        runtime: { ...manifest, rsc: "rsc" } as never,
      }),
    ).toThrow(
      "[evjs] createReactFrameworkServer() runtime.rsc must be an object.",
    );
    expect(() =>
      createReactFrameworkServer({
        runtime: manifest,
        loadModule: "load",
      } as never),
    ).toThrow(
      "[evjs] createReactFrameworkServer() loadModule must be a function.",
    );
    expect(() =>
      createReactFrameworkServer({
        runtime: manifest,
        renderModule: "render",
      } as never),
    ).toThrow(
      "[evjs] createReactFrameworkServer() renderModule must be a function.",
    );
    expect(() =>
      createReactFrameworkServer({ runtime: manifest, react: null as never }),
    ).toThrow("[evjs] createReactFrameworkServer() react must be an object.");
    expect(() =>
      createReactFrameworkServer({ runtime: manifest, rsc: [] as never }),
    ).toThrow("[evjs] createReactFrameworkServer() rsc must be an object.");
    expect(() =>
      createReactFrameworkServer({
        runtime: manifest,
        fallback: "render",
      } as never),
    ).toThrow(
      "[evjs] createReactFrameworkServer() fallback must be a render function or coordinator object.",
    );
    expect(() =>
      createReactFrameworkServer({
        runtime: manifest,
        rscCoordinator: { match: () => true } as never,
      }),
    ).toThrow(
      "[evjs] createReactFrameworkServer() rscCoordinator must be an RSC Flight function or coordinator object.",
    );
  });

  it("can restrict React framework page rendering to dev proxy requests", async () => {
    const manifest = createManifest();
    manifest.server = {
      renderers: {
        "dashboard-server": {
          kind: "page-server",
          owner: { pageId: "dashboard" },
          assets: { js: ["dashboard-server.js"], css: [] },
        },
      },
    };
    vi.stubGlobal("__EVJS_FRAMEWORK_RUNTIME__", manifest);
    vi.stubGlobal(
      "__EVJS_DEV_PAGE_RENDER_PROXY_HEADER__",
      "x-evjs-dev-page-render",
    );
    vi.stubGlobal("__EVJS_SERVER_MODULE_LOADER__", async () => ({
      default({ pageId }: { pageId?: string }) {
        return `Page ${pageId}`;
      },
    }));

    const framework = createReactFrameworkServer();
    if (!framework) throw new Error("Expected framework options");
    const app = createApp({ framework });

    const direct = await app.request("/dashboard");
    const proxied = await app.request("/dashboard", {
      headers: { "x-evjs-dev-page-render": "1" },
    });

    expect(direct.status).toBe(404);
    expect(proxied.status).toBe(200);
    expect(await proxied.text()).toContain(
      '<div id="app">Page dashboard</div>',
    );
  });

  it("allows MPA Document rendering without a dev proxy header", async () => {
    const manifest = createMpaManifest();
    manifest.server = {
      renderers: {
        "dashboard-server": {
          kind: "page-server",
          owner: { pageId: "dashboard" },
          assets: { js: ["dashboard-server.js"], css: [] },
        },
      },
    };
    vi.stubGlobal("__EVJS_FRAMEWORK_RUNTIME__", manifest);
    vi.stubGlobal(
      "__EVJS_DEV_PAGE_RENDER_PROXY_HEADER__",
      "x-evjs-dev-page-render",
    );
    vi.stubGlobal("__EVJS_SERVER_MODULE_LOADER__", async () => ({
      default({ pageId }: { pageId?: string }) {
        return `Page ${pageId}`;
      },
    }));

    const framework = createReactFrameworkServer();
    if (!framework) throw new Error("Expected framework options");
    const app = createApp({ framework });

    const document = await app.request("/dashboard.html");
    const semanticRoute = await app.request("/dashboard");

    expect(document.status).toBe(200);
    expect(await document.text()).toContain(
      '<div id="app">Page dashboard</div>',
    );
    expect(semanticRoute.status).toBe(404);
  });

  it("mounts RSC flight handling on the framework server path", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        rsc(ctx) {
          const pageUrl = ctx.pageUrl ? new URL(ctx.pageUrl) : undefined;
          return new Response(
            pageUrl ? `${pageUrl.pathname}${pageUrl.search}` : "missing-url",
            {
              headers: { "Content-Type": "text/x-component" },
            },
          );
        },
      },
    });

    const res = await app.request(
      "/__evjs/rsc?page=dashboard&url=%2Fdashboard%3Ftab%3Dstats",
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Type")).toBe("text/x-component");
    expect(await res.text()).toBe("/dashboard?tab=stats");
  });

  it("keeps RSC flight endpoints exact without collapsing empty segments", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    const renderFlight = vi.fn(
      () =>
        new Response("flight", {
          headers: { "Content-Type": "text/x-component" },
        }),
    );
    const app = createApp({
      framework: { runtime: manifest, rsc: renderFlight },
    });

    const trailingSlash = await app.request("/__evjs/rsc/?page=dashboard");
    const repeatedTrailingSlash = await app.request(
      "/__evjs/rsc//?page=dashboard",
    );
    const descendant = await app.request("/__evjs/rsc/child?page=dashboard");

    expect(trailingSlash.status).toBe(200);
    expect(repeatedTrailingSlash.status).toBe(404);
    expect(descendant.status).toBe(404);
    expect(renderFlight).toHaveBeenCalledTimes(1);
  });

  it("does not mount RSC flight handling without a server runtime endpoint", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    if (manifest.runtime.server) {
      delete manifest.runtime.server.rsc;
    }
    const rsc = vi.fn(
      () =>
        new Response("flight", {
          headers: { "Content-Type": "text/x-component" },
        }),
    );

    const app = createApp({
      framework: {
        runtime: manifest,
        rsc,
      },
    });

    const frameworkEndpoint = await app.request("/__evjs/rsc?page=dashboard");
    const customEndpoint = await app.request("/__custom/rsc?page=dashboard");

    expect(frameworkEndpoint.status).toBe(404);
    expect(customEndpoint.status).toBe(404);
    expect(rsc).not.toHaveBeenCalled();
  });

  it("serves RSC flight HEAD requests without a response body", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        rsc() {
          return new Response("flight", {
            headers: {
              "Content-Type": "text/x-component",
              "x-flight": "ok",
            },
          });
        },
      },
    });

    const res = await app.request("/__evjs/rsc?page=dashboard", {
      method: "HEAD",
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Type")).toBe("text/x-component");
    expect(res.headers.get("x-flight")).toBe("ok");
    expect(await res.text()).toBe("");
  });

  it("preserves explicit RSC flight cache headers", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        rsc() {
          return new Response("flight", {
            headers: {
              "Cache-Control": "s-maxage=30",
              "Content-Type": "text/x-component",
            },
          });
        },
      },
    });

    const res = await app.request("/__evjs/rsc?page=dashboard");

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("s-maxage=30");
    expect(res.headers.get("Content-Type")).toBe("text/x-component");
    expect(await res.text()).toBe("flight");
  });

  it("returns 405 for unsupported RSC flight methods", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        rsc() {
          return new Response("flight", {
            headers: { "Content-Type": "text/x-component" },
          });
        },
      },
    });

    const res = await app.request("/__evjs/rsc?page=dashboard", {
      method: "POST",
    });

    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, HEAD");
    await expect(res.text()).resolves.toBe("Method Not Allowed");
  });

  it("accepts an RSC coordinator", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        rsc: {
          match(ctx) {
            return new URL(ctx.request.url).searchParams.get("flight") === "1";
          },
          renderFlight() {
            return new Response("coordinator-flight", {
              headers: { "Content-Type": "text/x-component" },
            });
          },
        },
      },
    });

    const skipped = await app.request("/__evjs/rsc?page=dashboard");
    const matched = await app.request("/__evjs/rsc?page=dashboard&flight=1");

    expect(skipped.status).toBe(404);
    expect(matched.status).toBe(200);
    expect(await matched.text()).toBe("coordinator-flight");
  });

  it("reports invalid RSC coordinator match results", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    const invalidMatchApp = createApp({
      framework: {
        runtime: manifest,
        rsc: {
          match() {
            return "yes" as never;
          },
          renderFlight() {
            throw new Error("renderFlight should not run");
          },
        },
      },
    });

    const invalidMatch = await invalidMatchApp.request(
      "/__evjs/rsc?page=dashboard",
    );

    expect(invalidMatch.status).toBe(500);
    await expect(invalidMatch.text()).resolves.toContain(
      "[evjs] RSC Flight match failed: [evjs] RSC Flight coordinator match() must return a boolean.",
    );

    const throwingMatchApp = createApp({
      framework: {
        runtime: manifest,
        rsc: {
          match() {
            throw new Error("match exploded");
          },
          renderFlight() {
            throw new Error("renderFlight should not run");
          },
        },
      },
    });

    const throwingMatch = await throwingMatchApp.request(
      "/__evjs/rsc?page=dashboard",
    );

    expect(throwingMatch.status).toBe(500);
    await expect(throwingMatch.text()).resolves.toContain(
      "[evjs] RSC Flight match failed: match exploded",
    );
  });

  it("redacts RSC coordinator match and render exceptions in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const matchError = new Error("RSC match credential leaked");
    const renderError = new Error("RSC render credential leaked");
    const matchManifest = createManifest();
    configureRscManifest(matchManifest);
    const matchApp = createApp({
      framework: {
        runtime: matchManifest,
        rsc: {
          match() {
            throw matchError;
          },
          renderFlight() {
            throw new Error("renderFlight should not run");
          },
        },
      },
    });
    const renderManifest = createManifest();
    configureRscManifest(renderManifest);
    const renderApp = createApp({
      framework: {
        runtime: renderManifest,
        rsc() {
          throw renderError;
        },
      },
    });

    const matchResponse = await matchApp.request("/__evjs/rsc?page=dashboard");
    const renderResponse = await renderApp.request(
      "/__evjs/rsc?page=dashboard",
    );

    expect(matchResponse.status).toBe(500);
    await expect(matchResponse.text()).resolves.toBe("Internal server error");
    expect(renderResponse.status).toBe(500);
    await expect(renderResponse.text()).resolves.toBe("Internal server error");
    expect(consoleError).toHaveBeenCalledWith(
      "[evjs] RSC Flight match failed:",
      matchError,
    );
    expect(consoleError).toHaveBeenCalledWith(
      "[evjs] RSC Flight render failed:",
      renderError,
    );
  });

  it("reports non-Response RSC coordinator results", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        rsc() {
          return null as never;
        },
      },
    });

    const res = await app.request("/__evjs/rsc?page=dashboard");

    expect(res.status).toBe(500);
    await expect(res.text()).resolves.toContain(
      "[evjs] RSC Flight coordinator renderFlight() must return a Response.",
    );
  });

  it("preserves non-success RSC coordinator responses without Flight media type", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        rsc() {
          return new Response("not ready", {
            status: 404,
            headers: { "Content-Type": "text/plain" },
          });
        },
      },
    });

    const res = await app.request("/__evjs/rsc?page=dashboard");

    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toBe("text/plain");
    await expect(res.text()).resolves.toBe("not ready");
  });

  it("reports non-Flight RSC coordinator response media types", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        rsc() {
          return new Response(JSON.stringify({ ok: true }), {
            headers: { "Content-Type": "application/json" },
          });
        },
      },
    });

    const res = await app.request("/__evjs/rsc?page=dashboard");

    expect(res.status).toBe(500);
    await expect(res.text()).resolves.toContain(
      '[evjs] RSC Flight coordinator renderFlight() must return Content-Type "text/x-component"; received "application/json".',
    );
  });

  it("reports missing RSC coordinator response media types", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        rsc() {
          return new Response(null);
        },
      },
    });

    const res = await app.request("/__evjs/rsc?page=dashboard");

    expect(res.status).toBe(500);
    await expect(res.text()).resolves.toContain(
      '[evjs] RSC Flight coordinator renderFlight() must return Content-Type "text/x-component"; received missing Content-Type.',
    );
  });

  it("returns explicit RSC request validation errors", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        rsc() {
          return new Response("flight", {
            headers: { "Content-Type": "text/x-component" },
          });
        },
      },
    });

    const missingPage = await app.request("/__evjs/rsc");
    expect(missingPage.status).toBe(400);
    await expect(missingPage.text()).resolves.toContain(
      "missing the page query parameter",
    );

    const unsafePage = await app.request("/__evjs/rsc?page=../dashboard");
    expect(unsafePage.status).toBe(400);
    await expect(unsafePage.text()).resolves.toContain(
      "page query parameter must contain only letters, numbers, underscores, or hyphens",
    );

    const whitespacePage = await app.request("/__evjs/rsc?page=%20dashboard");
    expect(whitespacePage.status).toBe(400);
    await expect(whitespacePage.text()).resolves.toContain(
      "page query parameter must contain only letters, numbers, underscores, or hyphens",
    );

    const unknownPage = await app.request("/__evjs/rsc?page=unknown");
    expect(unknownPage.status).toBe(404);
    await expect(unknownPage.text()).resolves.toContain(
      'RSC page "unknown" is not in the runtime',
    );

    manifest.routing.pages.dashboard.render = "ssr";
    manifest.routing.pages.dashboard.componentModel = "client";
    const nonRscPage = await app.request("/__evjs/rsc?page=dashboard");
    expect(nonRscPage.status).toBe(404);
    await expect(nonRscPage.text()).resolves.toContain(
      'not configured with componentModel: "rsc"',
    );
  });

  it("rejects invalid RSC Flight page url values", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        rsc() {
          return new Response("flight", {
            headers: { "Content-Type": "text/x-component" },
          });
        },
      },
    });

    const relative = await app.request(
      "/__evjs/rsc?page=dashboard&url=dashboard",
    );
    expect(relative.status).toBe(400);
    await expect(relative.text()).resolves.toContain(
      'url must be an absolute path starting with "/"',
    );

    const crossOrigin = await app.request(
      "/__evjs/rsc?page=dashboard&url=https%3A%2F%2Fevil.example%2Fdashboard",
    );
    expect(crossOrigin.status).toBe(400);
    await expect(crossOrigin.text()).resolves.toContain(
      'url must be an absolute path starting with "/"',
    );

    const hash = await app.request(
      "/__evjs/rsc?page=dashboard&url=%2Fdashboard%23details",
    );
    expect(hash.status).toBe(400);
    await expect(hash.text()).resolves.toContain(
      "url must stay on the same origin and must not include a hash",
    );
  });

  it("rejects RSC Flight page urls that do not match the requested page", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    addRscManifestPage(manifest, {
      pageId: "settings",
      path: "/settings",
      renderer: "settings-rsc",
    });
    const app = createApp({
      framework: {
        runtime: manifest,
        rsc() {
          return new Response("flight", {
            headers: { "Content-Type": "text/x-component" },
          });
        },
      },
    });

    const res = await app.request("/__evjs/rsc?page=dashboard&url=%2Fsettings");

    expect(res.status).toBe(400);
    await expect(res.text()).resolves.toContain(
      'url does not match page "dashboard"',
    );
  });

  it("accepts MPA Document URLs for RSC Flight page validation", async () => {
    const spaManifest = createManifest();
    configureRscManifest(spaManifest);
    const manifest = createMpaManifest(spaManifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        rsc(ctx) {
          return new Response(new URL(ctx.pageUrl ?? "about:blank").pathname, {
            headers: { "Content-Type": "text/x-component" },
          });
        },
      },
    });

    const response = await app.request(
      "/__evjs/rsc?page=dashboard&url=%2Fdashboard.html",
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("/dashboard.html");
  });

  it("accepts RSC Flight page urls that match dynamic page routes", async () => {
    const manifest = createManifest();
    configureRscManifest(manifest);
    addRscManifestPage(manifest, {
      pageId: "user",
      path: "/users/$userId",
      renderer: "user-rsc",
    });
    const app = createApp({
      framework: {
        runtime: manifest,
        rsc(ctx) {
          const pageUrl = ctx.pageUrl ? new URL(ctx.pageUrl) : undefined;
          return new Response(pageUrl?.pathname ?? "missing-url", {
            headers: { "Content-Type": "text/x-component" },
          });
        },
      },
    });

    const res = await app.request(
      "/__evjs/rsc?page=user&url=%2Fusers%2F42%3Ftab%3Dprofile",
    );

    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe("/users/42");

    const repeatedTrailingSlash = await app.request(
      "/__evjs/rsc?page=user&url=%2Fusers%2F42%2F%2F",
    );
    expect(repeatedTrailingSlash.status).toBe(400);
    await expect(repeatedTrailingSlash.text()).resolves.toContain(
      'url does not match page "user"',
    );
  });

  it("creates a default RSC coordinator from a React framework runtime", async () => {
    const manifest = createManifest();
    configureRscPage(manifest);
    manifest.rsc = {
      pages: {
        dashboard: {
          renderer: "dashboard-rsc",
          assets: { js: ["dashboard-rsc.js"], css: [] },
        },
      },
    };
    manifest.server = {
      renderers: {
        "dashboard-rsc": {
          kind: "rsc-page",
          owner: { pageId: "dashboard" },
          assets: { js: ["dashboard-rsc.js"], css: [] },
        },
        "dashboard-server": {
          kind: "page-server",
          owner: { pageId: "dashboard" },
          assets: { js: ["dashboard-server.js"], css: [] },
        },
      },
    };
    vi.stubGlobal("__EVJS_FRAMEWORK_RUNTIME__", manifest);
    vi.stubGlobal("__EVJS_SERVER_MODULE_LOADER__", async () => ({
      renderFlight(ctx: { pageId?: string }) {
        return new Response(`flight:${ctx.pageId}`, {
          headers: {
            "Content-Type": "text/x-component; charset=utf-8",
          },
        });
      },
    }));

    const framework = createReactFrameworkServer();
    if (!framework) throw new Error("Expected framework options");
    const app = createApp({ framework });

    const res = await app.request("/__evjs/rsc?page=dashboard");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/x-component");
    await expect(res.text()).resolves.toBe("flight:dashboard");
  });

  it("does not create a default RSC coordinator without a server runtime endpoint", async () => {
    const manifest = createManifest();
    configureRscPage(manifest);
    if (manifest.runtime.server) {
      delete manifest.runtime.server.rsc;
    }
    manifest.rsc = {
      pages: {
        dashboard: {
          renderer: "dashboard-rsc",
          assets: { js: ["dashboard-rsc.js"], css: [] },
        },
      },
    };
    manifest.server = {
      renderers: {
        "dashboard-rsc": {
          kind: "rsc-page",
          owner: { pageId: "dashboard" },
          assets: { js: ["dashboard-rsc.js"], css: [] },
        },
        "dashboard-server": {
          kind: "page-server",
          owner: { pageId: "dashboard" },
          assets: { js: ["dashboard-server.js"], css: [] },
        },
      },
    };
    vi.stubGlobal("__EVJS_FRAMEWORK_RUNTIME__", manifest);
    vi.stubGlobal("__EVJS_SERVER_MODULE_LOADER__", async () => ({
      renderFlight(ctx: { pageId?: string }) {
        return new Response(`manifest-flight:${ctx.pageId}`, {
          headers: {
            "Content-Type": "text/x-component; charset=utf-8",
          },
        });
      },
    }));

    const framework = createReactFrameworkServer();
    if (!framework) throw new Error("Expected framework options");
    expect(framework.rsc).toBeUndefined();
    const app = createApp({ framework });

    const staleEndpoint = await app.request("/__evjs/rsc?page=dashboard");
    const customEndpoint = await app.request("/__custom/rsc?page=dashboard");

    expect(staleEndpoint.status).toBe(404);
    expect(customEndpoint.status).toBe(404);
  });

  it("replaces nested Suspense fallbacks without truncating at an inner closing marker", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        hero: {
          id: "hero",
          assets: { js: ["dashboard-hero-ppr-region.js"], css: [] },
        },
      },
    };
    configurePprRendering(manifest);
    const app = createApp({
      framework: {
        runtime: manifest,
        render(ctx) {
          if (!ctx.regionId) {
            return "<!doctype html><html><body><!--$!--><section><!--$--><span>inner</span><!--/$--><span>outer</span></section><!--/$--><p>after</p></body></html>";
          }
          return "<section>resolved-hero</section>";
        },
      },
    });

    const response = await app.request("/dashboard");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("x-evjs-ppr")).toBe("merged");
    expect(html).toBe(
      "<!doctype html><html><body><section>resolved-hero</section><p>after</p></body></html>",
    );
  });

  it("streams explicit PPR regions concurrently without head-of-line blocking", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "stream",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        slow: {
          id: "slow",
          assets: { js: ["dashboard-slow-ppr-region.js"], css: [] },
        },
        fast: {
          id: "fast",
          assets: { js: ["dashboard-fast-ppr-region.js"], css: [] },
        },
      },
    };
    configurePprRendering(manifest);
    let resolveSlow: ((value: string) => void) | undefined;
    const slowPromise = new Promise<string>((resolve) => {
      resolveSlow = resolve;
    });
    const app = createApp({
      framework: {
        runtime: manifest,
        async render(ctx) {
          if (!ctx.regionId) {
            return '<!doctype html><html><body><div data-evjs-ppr-region="slow">s</div><div data-evjs-ppr-region="fast">f</div></body></html>';
          }
          if (ctx.regionId === "slow") return slowPromise;
          return "<p>fast-ready</p>";
        },
      },
    });

    const response = await app.request("/dashboard");
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) throw new Error("Expected readable response body.");
    const decoder = new TextDecoder();
    let streamed = "";
    while (!streamed.includes("fast-ready")) {
      const { value, done } = await reader.read();
      if (done) break;
      streamed += decoder.decode(value, { stream: true });
    }
    expect(streamed).toContain("fast-ready");
    expect(streamed).not.toContain("slow-ready");

    resolveSlow?.("<p>slow-ready</p>");
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      streamed += decoder.decode(value, { stream: true });
    }
    expect(streamed).toContain("slow-ready");
    expect(streamed.indexOf("fast-ready")).toBeLessThan(
      streamed.indexOf("slow-ready"),
    );
  });

  it("canonicalizes PPR region query parameter order and allows Vary: Accept-Encoding in shared cache", async () => {
    const manifest = createManifest();
    manifest.routing.pages.dashboard.ppr = {
      delivery: "merge",
      shell: { js: ["dashboard-ppr-shell.js"], css: [] },
      regions: {
        inventory: {
          id: "inventory",
          assets: { js: ["dashboard-inventory-ppr-region.js"], css: [] },
          cache: { revalidate: 60 },
        },
      },
    };
    configurePprRendering(manifest);
    let renderCount = 0;
    const app = createApp({
      framework: {
        runtime: manifest,
        render() {
          renderCount += 1;
          return new Response(`<p>count:${renderCount}</p>`, {
            headers: {
              "Content-Type": "text/html",
              Vary: "Accept-Encoding",
            },
          });
        },
      },
    });

    const first = await app.request(
      "/__evjs/ppr/dashboard/inventory?url=%2Fdashboard%3Fb%3D2%26a%3D1",
    );
    const second = await app.request(
      "/__evjs/ppr/dashboard/inventory?url=%2Fdashboard%3Fa%3D1%26b%3D2",
    );

    expect(first.headers.get("x-evjs-cache")).toBe("MISS");
    expect(second.headers.get("x-evjs-cache")).toBe("HIT");
    expect(await second.text()).toBe("<p>count:1</p>");
    expect(renderCount).toBe(1);
  });

  it("preserves multiple Set-Cookie headers returned by HTML render results", async () => {
    const manifest = createManifest();
    const headers = new Headers();
    headers.append("Set-Cookie", "a=1; Path=/");
    headers.append("Set-Cookie", "b=2; Path=/; HttpOnly");
    const app = createApp({
      framework: {
        runtime: manifest,
        render() {
          return {
            html: "<!doctype html><html><body>ok</body></html>",
            headers,
          };
        },
      },
    });

    const response = await app.request("/dashboard");
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([
      "a=1; Path=/",
      "b=2; Path=/; HttpOnly",
    ]);
  });
});

function createManifest(): SpaFrameworkRuntime {
  return {
    version: 1,
    buildId: "test",
    publicPath: "/",
    runtime: {
      server: {
        basepath: "/__evjs",
        fn: "__evjs/fn",
        rsc: "__evjs/rsc",
      },
    },
    routing: {
      kind: "spa",
      pages: {
        dashboard: {
          assets: { js: [], css: [] },
          render: "ssr",
          rendering: {
            component: "server",
            html: "server",
            streaming: false,
            hydrate: "load",
          },
        },
      },
      routes: [
        {
          id: "dashboard",
          path: "/dashboard",
          pageId: "dashboard",
        },
      ],
    },
    server: {
      renderers: {
        "dashboard-server": {
          kind: "page-server",
          owner: { pageId: "dashboard" },
          assets: { js: ["dashboard-server.js"], css: [] },
        },
      },
    },
  };
}

function createMpaManifest(
  manifest: SpaFrameworkRuntime = createManifest(),
): MpaFrameworkRuntime {
  const pages = Object.fromEntries(
    Object.entries(manifest.routing.pages).map(([pageId, page]) => {
      const route = manifest.routing.routes.find(
        (candidate) => candidate.pageId === pageId,
      );
      return [
        pageId,
        {
          ...page,
          ...(route ? { path: route.path, routeId: route.id } : {}),
        },
      ];
    }),
  );
  return {
    ...manifest,
    routing: {
      kind: "mpa",
      pages,
    },
  };
}

function configureRscManifest(manifest: SpaFrameworkRuntime): void {
  configureRscPage(manifest);
  manifest.rsc = {
    pages: {
      dashboard: {
        renderer: "dashboard-rsc",
        assets: { js: ["dashboard-rsc.js"], css: [] },
      },
    },
  };
  manifest.server = {
    renderers: {
      "dashboard-rsc": {
        kind: "rsc-page",
        owner: { pageId: "dashboard" },
        assets: { js: ["dashboard-rsc.js"], css: [] },
      },
      "dashboard-server": {
        kind: "page-server",
        owner: { pageId: "dashboard" },
        assets: { js: ["dashboard-server.js"], css: [] },
      },
    },
  };
}

function addRscManifestPage(
  manifest: SpaFrameworkRuntime,
  options: {
    pageId: string;
    path: string;
    renderer: string;
  },
): void {
  const rscPages = manifest.rsc?.pages;
  const serverRenderers = manifest.server?.renderers;
  if (!rscPages || !serverRenderers) {
    throw new Error("configureRscManifest() must run before adding RSC pages.");
  }

  const rendererAssets = { js: [`${options.renderer}.js`], css: [] };
  manifest.routing.pages[options.pageId] = {
    assets: { js: [], css: [] },
    render: "ssr",
    rendering: {
      component: "rsc",
      html: "server",
      streaming: true,
      hydrate: "none",
    },
    componentModel: "rsc",
  };
  manifest.routing.routes.push({
    id: options.pageId,
    path: options.path,
    pageId: options.pageId,
  });
  rscPages[options.pageId] = {
    renderer: options.renderer,
    assets: rendererAssets,
  };
  serverRenderers[options.renderer] = {
    kind: "rsc-page",
    owner: { pageId: options.pageId },
    assets: rendererAssets,
  };
  serverRenderers[`${options.pageId}-server`] = {
    kind: "page-server",
    owner: { pageId: options.pageId },
    assets: { js: [`${options.pageId}-server.js`], css: [] },
  };
}

function configureRscPage(manifest: SpaFrameworkRuntime): void {
  manifest.routing.pages.dashboard.render = "ssr";
  manifest.routing.pages.dashboard.componentModel = "rsc";
  manifest.routing.pages.dashboard.rendering = {
    component: "rsc",
    html: "server",
    streaming: true,
    hydrate: "none",
  };
}

function configurePprRendering(manifest: SpaFrameworkRuntime): void {
  const delivery = manifest.routing.pages.dashboard.ppr?.delivery ?? "merge";
  manifest.routing.pages.dashboard.rendering = {
    component: "server",
    html: "partial",
    prerender: "partial",
    streaming: delivery === "stream",
    hydrate: "none",
  };
}
