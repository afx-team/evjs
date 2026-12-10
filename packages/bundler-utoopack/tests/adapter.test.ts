import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BundlerBuildFacts } from "@evjs/ev/_internal/build";
import {
  buildHtml,
  createBuildPlan,
  createCoreGraph,
  generateHtml,
  reserveClientDevMiddlewareUpstreamPort,
} from "@evjs/ev/_internal/build";
import {
  type Config,
  type ResolvedConfig,
  resolveConfig,
} from "@evjs/ev/config";
import type { PluginHooks } from "@evjs/ev/plugin";
import type { BuildOutput, BuildPlan, CoreGraph } from "@evjs/shared/manifest";
import {
  createDeploymentMetadata,
  linkBuildOutput,
} from "@evjs/shared/manifest";
import type { ConfigComplete } from "@utoo/pack";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withPageRoutingDefaults } from "../../ev/esm/_internal/build/discovery/convention-config.js";
import { createClientRuntime } from "../../ev/src/_internal/build/output/framework-runtime.js";
import { createUtoopackConfig } from "../src/adapter/config/create-config.js";
import type { UtoopackDevWorkerOptions } from "../src/adapter/development/dev-session.js";
import { utoopackAdapter } from "../src/adapter/index.js";

const utoopackMock = vi.hoisted(() => ({
  clientStats: undefined as string | undefined,
  omitClientStats: false,
  deferInitialServerBuild: false,
  deferInitialClientBuild: false,
  analyze:
    vi.fn<
      (
        options: { config: ConfigComplete },
        projectPath: string,
        rootPath: undefined,
        analyzeOptions: { outputPath?: string },
      ) => Promise<{ outputPath: string }>
    >(),
  markUtoopackProcessForBuild: vi.fn(),
  sessionClose: vi.fn(async () => {}),
  startUtoopackDevSession: vi.fn(
    ({ config, server, onBuild, onServerError }: UtoopackDevWorkerOptions) => {
      let resolveReady!: (context: {
        port: number;
        hostname: string;
        clientPaths: string[];
        spaHistoryFallbackUpdated: boolean;
      }) => void;
      let rejectReady!: (error: unknown) => void;
      const ready = new Promise<{
        port: number;
        hostname: string;
        clientPaths: string[];
        spaHistoryFallbackUpdated: boolean;
      }>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      const runtime = utoopackMock.requireUtoopack();
      void runtime
        .serve({ config }, undefined, undefined, {
          ...(server as object),
          onClientBuild: (context: {
            clientPaths: string[];
            isRebuild: boolean;
          }) => onBuild?.({ kind: "client", context }),
          onReady(context: {
            port: number;
            hostname: string;
            clientPaths?: string[];
          }) {
            const fallbackRule = config.devServer?.proxy?.find(
              (candidate) =>
                typeof candidate.pathRewrite === "object" &&
                candidate.pathRewrite?.["^/.*$"] === "/",
            );
            if (fallbackRule) {
              fallbackRule.target = `http://localhost:${context.port}`;
            }
            resolveReady({
              clientPaths: [],
              ...context,
              spaHistoryFallbackUpdated: Boolean(fallbackRule),
            });
          },
        })
        .then(async () => {
          if (config.server && !utoopackMock.deferInitialServerBuild) {
            await onBuild?.({ kind: "server" });
          }
        })
        .catch((error) => {
          onServerError?.(
            error instanceof Error ? error : new Error(String(error)),
          );
          rejectReady(error);
        });
      return {
        ready,
        done: new Promise<void>(() => {}),
        failure: new Promise<never>(() => {}),
        throwIfFailed() {},
        close: utoopackMock.sessionClose,
      };
    },
  ),
  requireUtoopack: vi.fn(() => ({
    analyze: utoopackMock.analyze,
    moduleReferencesVersion: 1,
    serve: vi.fn(async ({ config }, _projectPath, _rootPath, serverOptions) => {
      const fs = await import("node:fs");
      const path = await import("node:path");
      const clientOutDir = config.output.path;

      await fs.promises.mkdir(clientOutDir, { recursive: true });
      await fs.promises.writeFile(path.join(clientOutDir, "main.js"), "");
      await fs.promises.writeFile(path.join(clientOutDir, "main.css"), "");
      const writeClientStats = () =>
        fs.promises.writeFile(
          path.join(clientOutDir, "stats.json"),
          utoopackMock.clientStats ??
            JSON.stringify({
              entrypoints: {
                main: {
                  assets: [{ name: "main.js" }, { name: "main.css" }],
                },
              },
            }),
        );
      if (!utoopackMock.omitClientStats) await writeClientStats();

      if (config.server) {
        const serverOutDir = config.server.output.path;
        await fs.promises.mkdir(serverOutDir, { recursive: true });
        const serverEntryNames: string[] = Array.isArray(config.server.entry)
          ? config.server.entry.map((entry: { name: string }) => entry.name)
          : ["server"];
        await Promise.all(
          serverEntryNames.map((name) =>
            fs.promises.writeFile(path.join(serverOutDir, `${name}.js`), ""),
          ),
        );
        await fs.promises.writeFile(
          path.join(serverOutDir, "stats.json"),
          JSON.stringify({
            assets: serverEntryNames.map((name) => ({
              name: `${name}.js`,
            })),
            entrypoints: Object.fromEntries(
              serverEntryNames.map((name) => [
                name,
                { assets: [{ name: `${name}.js` }] },
              ]),
            ),
          }),
        );
      }
      if (
        !utoopackMock.omitClientStats &&
        !utoopackMock.deferInitialClientBuild
      ) {
        await serverOptions?.onClientBuild?.({
          clientPaths: ["main.js"],
          isRebuild: false,
        });
      }
      await serverOptions?.onReady?.({
        port: serverOptions.port === 3000 ? 3210 : (serverOptions.port ?? 3210),
        hostname: "0.0.0.0",
      });
    }),
    build: vi.fn(
      async ({ config }: { config: ConfigComplete }, projectPath: string) => {
        const fs = await import("node:fs");
        const path = await import("node:path");
        const outputPath = config.output?.path;
        if (!outputPath) throw new Error("Mock build output path is required.");
        const clientOutDir = path.resolve(projectPath, outputPath);
        const entrypoints = Object.fromEntries(
          config.entry.map((entry) => [
            entry.name,
            { assets: [{ name: `${entry.name}.js` }] },
          ]),
        );
        await fs.promises.mkdir(clientOutDir, { recursive: true });
        await Promise.all(
          config.entry.map((entry) =>
            fs.promises.writeFile(
              path.join(clientOutDir, `${entry.name}.js`),
              "",
            ),
          ),
        );
        await fs.promises.writeFile(
          path.join(clientOutDir, "stats.json"),
          JSON.stringify({ entrypoints }),
        );
      },
    ),
  })),
}));

vi.mock("../src/adapter/development/dev-session.js", () => ({
  startUtoopackDevSession: utoopackMock.startUtoopackDevSession,
}));

vi.mock("../src/adapter/development/dev-process-mode.js", () => ({
  markUtoopackProcessForBuild: utoopackMock.markUtoopackProcessForBuild,
}));

vi.mock("node:module", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:module")>();
  return {
    ...actual,
    createRequire(filename: string | URL) {
      const actualRequire = actual.createRequire(filename);
      const mockRequire = ((specifier: string) =>
        specifier === "@utoo/pack"
          ? utoopackMock.requireUtoopack()
          : actualRequire(specifier)) as ReturnType<
        typeof actual.createRequire
      >;
      return Object.assign(mockRequire, actualRequire);
    },
  };
});

const CLIENT_RUNTIME_SCRIPT_ID = "__EVJS_CLIENT_RUNTIME__";
const tempDirs: string[] = [];

async function waitForCondition(
  condition: () => boolean,
  message: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function clientStatsFor(assets: string[], includeInventory = true): string {
  const values = assets.map((name) => ({ name }));
  return JSON.stringify({
    ...(includeInventory ? { assets: values } : {}),
    entrypoints: { main: { assets: values } },
  });
}

async function writeClientStats(
  cwd: string,
  assets: string[],
  inventory = true,
) {
  const clientDir = path.join(cwd, "dist/client");
  await fs.promises.mkdir(clientDir, { recursive: true });
  await Promise.all(
    assets.map((asset) =>
      fs.promises.writeFile(path.join(clientDir, asset), ""),
    ),
  );
  await fs.promises.writeFile(
    path.join(clientDir, "stats.json"),
    clientStatsFor(assets, inventory),
  );
}

async function startDevFixture(
  server = false,
  beforePublish?: (isRebuild: boolean) => Promise<void>,
) {
  const cwd = await makeProject();
  const initialAssets = ["root-old.js", "main.js"];
  utoopackMock.clientStats = clientStatsFor(initialAssets);
  await writeClientStats(cwd, initialAssets);
  const config = await resolveProjectConfig(cwd, {
    dev: { port: await reserveClientDevMiddlewareUpstreamPort() },
    routing: { mode: "spa" },
  });
  const context = await createBuildContext(config, cwd);
  if (server) {
    const page = context.graph.pages.index;
    if (!page) throw new Error("Expected index Page.");
    page.render = "ssr";
    context.plan = createBuildPlan(config, context.graph, {
      mode: "development",
    });
  }
  const outputs: BuildOutput[] = [];
  const facts: BundlerBuildFacts[] = [];
  const rebuildFlags: boolean[] = [];
  const clientOutputLocks: boolean[] = [];
  const onServerBundleReady = vi.fn(async () => {});
  const onServerBundleUnavailable = vi.fn();
  const callbacks = createFrameworkCallbacks({
    config,
    cwd,
    ...context,
    onBuildOutput: (output) => {
      outputs.push(output);
    },
    onServerBundleReady,
  });
  const controller = await utoopackAdapter.dev({
    config,
    cwd,
    plan: context.plan,
    signal: new AbortController().signal,
    hooks: [],
    callbacks: {
      ...callbacks,
      onServerBundleUnavailable,
      async onBuildFacts(snapshot, options) {
        facts.push(snapshot);
        rebuildFlags.push(options.isRebuild);
        clientOutputLocks.push(options.clientOutputLocked === true);
        await beforePublish?.(options.isRebuild);
        return callbacks.onBuildFacts(snapshot, options);
      },
    },
  });
  return {
    cwd,
    controller,
    outputs,
    facts,
    rebuildFlags,
    clientOutputLocks,
    onServerBundleReady,
    onServerBundleUnavailable,
    html: () =>
      fs.promises.readFile(path.join(cwd, "dist/client/index.html"), "utf-8"),
    clientBuild: (isRebuild = true) =>
      utoopackMock.startUtoopackDevSession.mock.calls
        .at(-1)?.[0]
        .onBuild?.({ kind: "client", context: { clientPaths: [], isRebuild } }),
    serverBuild: (diagnostic?: string) =>
      utoopackMock.startUtoopackDevSession.mock.calls
        .at(-1)?.[0]
        .onBuild?.({ kind: "server", diagnostic }),
    projectBuild: (changedTargets: ("client" | "server")[]) =>
      utoopackMock.startUtoopackDevSession.mock.calls
        .at(-1)?.[0]
        .onBuild?.({ kind: "project", changedTargets }),
  };
}

async function makeProject(pageId = "index") {
  const cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), "evjs-dev-"));
  tempDirs.push(cwd);
  await fs.promises.mkdir(path.join(cwd, "src"), { recursive: true });
  await fs.promises.writeFile(
    path.join(cwd, "index.html"),
    '<!doctype html><html><head></head><body><div id="app"></div></body></html>',
    "utf-8",
  );
  await fs.promises.writeFile(
    path.join(cwd, "src/main.tsx"),
    "console.log('client');",
    "utf-8",
  );
  const pageDir =
    pageId === "index"
      ? path.join(cwd, "src/pages")
      : path.join(cwd, "src/pages", pageId);
  await fs.promises.mkdir(pageDir, { recursive: true });
  await fs.promises.writeFile(
    path.join(pageDir, "page.tsx"),
    "export default function Page() { return null; }",
    "utf-8",
  );
  return cwd;
}

async function resolveProjectConfig(
  cwd: string,
  config: Config<ConfigComplete>,
): Promise<ResolvedConfig<ConfigComplete>> {
  return withPageRoutingDefaults(resolveConfig(config), config, cwd);
}

afterEach(async () => {
  utoopackMock.clientStats = undefined;
  utoopackMock.omitClientStats = false;
  utoopackMock.deferInitialServerBuild = false;
  utoopackMock.deferInitialClientBuild = false;
  utoopackMock.analyze.mockReset();
  utoopackMock.sessionClose.mockClear();
  utoopackMock.startUtoopackDevSession.mockClear();
  utoopackMock.markUtoopackProcessForBuild.mockClear();
  utoopackMock.requireUtoopack.mockClear();
  await Promise.all(
    tempDirs.splice(0).map((dir) =>
      fs.promises.rm(dir, {
        recursive: true,
        force: true,
      }),
    ),
  );
});

function createFrameworkCallbacks(options: {
  config: ResolvedConfig<ConfigComplete>;
  cwd: string;
  graph: CoreGraph;
  plan: BuildPlan;
  hooks?: PluginHooks<ConfigComplete>[];
  onBuildOutput?: (output: BuildOutput) => void | Promise<void>;
  onServerBundleReady?: () => Promise<void>;
}) {
  let graph = options.graph;
  let plan = options.plan;
  const hooks = options.hooks ?? [];
  return {
    update(nextGraph: CoreGraph, nextPlan: BuildPlan) {
      graph = nextGraph;
      plan = nextPlan;
    },
    async onBuildFacts(
      facts: BundlerBuildFacts,
      _options: { readonly isRebuild: boolean },
    ) {
      const output = linkBuildOutput({
        graph,
        plan,
        clientEntryAssets: facts.clientEntryAssets,
        serverEntryAssets: facts.serverEntryAssets,
      });

      const rootDir = path.join(options.cwd, plan.distDir);
      const clientDir = path.resolve(options.cwd, plan.output.clientDir);
      await fs.promises.mkdir(rootDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(rootDir, "deployment-metadata.json"),
        JSON.stringify(createDeploymentMetadata(output), null, 2),
        "utf-8",
      );
      await fs.promises.mkdir(clientDir, { recursive: true });

      for (const html of plan.html) {
        const pageId = html.owner.pageId;
        const appId = html.owner.appId;
        const assets = pageId
          ? output.pages[pageId]?.assets
          : appId
            ? output.apps[appId]?.assets
            : undefined;
        if (!assets) continue;

        const doc = generateHtml({
          template: path.resolve(options.cwd, html.template),
          js: assets.js,
          css: assets.css,
        });
        doc.documentElement?.setAttribute("data-evjs-build", output.buildId);
        if (pageId) {
          doc.documentElement?.setAttribute("data-evjs-kind", "page");
          doc.documentElement?.setAttribute("data-evjs-id", pageId);
        } else if (appId) {
          doc.documentElement?.setAttribute("data-evjs-kind", "app");
          doc.documentElement?.setAttribute("data-evjs-id", appId);
        }
        embedClientRuntime(doc, output);

        const finalHtml = await buildHtml({
          doc,
          hooks,
          pluginContext: {
            mode: plan.mode,
            cwd: options.cwd,
            config: options.config,
            logger: console as never,
            writeTypes: true,
            hasPlugin: () => false,
            getPluginIRState: () => undefined,
            addWatchFile() {},
          },
          html: {
            documentId: html.id,
            applicationId: appId ?? "default",
            owner: pageId ? { kind: "page", pageId } : { kind: "application" },
            template: html.template,
            fileName: html.fileName,
            assets,
          },
          output,
        });
        const outPath = path.join(clientDir, html.fileName);
        await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
        await fs.promises.writeFile(outPath, finalHtml, "utf-8");
      }
      await options.onBuildOutput?.(output);
      return "published" as const;
    },
    onServerBundleReady: options.onServerBundleReady ?? vi.fn(async () => {}),
  };
}

function embedClientRuntime(
  doc: ReturnType<typeof generateHtml>,
  output: BuildOutput,
): void {
  const body = doc.body ?? doc.querySelector("body");
  if (!body) return;
  const json = JSON.stringify(createClientRuntime(output)).replace(
    /</g,
    "\\u003c",
  );
  const script = doc.createElement("script");
  script.id = CLIENT_RUNTIME_SCRIPT_ID;
  script.setAttribute("type", "application/json");
  script.textContent = json;
  const firstScript = body.querySelector("script[src]");
  if (firstScript) {
    body.insertBefore(script, firstScript);
    return;
  }
  body.appendChild(script);
}

describe("utoopackAdapter build", () => {
  it("checks the process mode before starting a Project", async () => {
    const cwd = await makeProject();
    const config = await resolveProjectConfig(cwd, {
      routing: { mode: "spa" },
    });
    const buildContext = await createBuildContext(config, cwd);

    await expect(
      utoopackAdapter.build({
        config,
        cwd,
        plan: buildContext.plan,
        hooks: [],
      }),
    ).resolves.toBeDefined();
    expect(utoopackMock.markUtoopackProcessForBuild).toHaveBeenCalledTimes(1);
    expect(
      utoopackMock.markUtoopackProcessForBuild.mock.invocationCallOrder[0],
    ).toBeLessThan(utoopackMock.requireUtoopack.mock.invocationCallOrder[0]);
  });
});

describe("utoopackAdapter analyze", () => {
  it("uses the final production configuration without touching existing output", async () => {
    const cwd = await makeProject();
    const config = await resolveProjectConfig(cwd, {
      routing: { mode: "spa" },
    });
    const { graph } = await createBuildContext(config, cwd);
    const plan = createBuildPlan(config, graph, { mode: "production" });
    const stats = path.resolve(cwd, plan.output.clientDir, "stats.json");
    const serverSentinel = path.resolve(cwd, plan.output.serverDir, "keep.txt");
    for (const filename of [stats, serverSentinel]) {
      await fs.promises.mkdir(path.dirname(filename), { recursive: true });
      await fs.promises.writeFile(filename, "existing output");
    }
    const outputPath = "reports/before";
    const reportPath = path.resolve(cwd, outputPath);
    utoopackMock.analyze.mockResolvedValue({ outputPath: reportPath });

    await expect(
      utoopackAdapter.analyze?.({
        config,
        cwd,
        plan,
        hooks: [
          {
            configureBundler(packConfig) {
              packConfig.resolve = {
                ...packConfig.resolve,
                alias: {
                  ...packConfig.resolve?.alias,
                  "report-test": "./src/main.tsx",
                },
              };
            },
          },
        ],
        outputPath,
      }),
    ).resolves.toEqual({ outputPath: reportPath });
    expect(utoopackMock.analyze).toHaveBeenCalledWith(
      {
        config: expect.objectContaining({
          mode: "production",
          entry: expect.arrayContaining([
            expect.objectContaining({ name: "main" }),
          ]),
          resolve: expect.objectContaining({
            alias: expect.objectContaining({ "report-test": "./src/main.tsx" }),
          }),
        }),
      },
      cwd,
      undefined,
      { outputPath },
    );
    expect(await fs.promises.readFile(stats, "utf-8")).toBe("existing output");
    expect(await fs.promises.readFile(serverSentinel, "utf-8")).toBe(
      "existing output",
    );
  });
});

describe("utoopackAdapter output safety", () => {
  it("preserves external files when the server output traverses a symlink", async () => {
    const cwd = await makeProject();
    const outside = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "evjs-output-outside-"),
    );
    tempDirs.push(outside);
    const externalServerDir = path.join(outside, "server");
    const sentinel = path.join(externalServerDir, "sentinel.txt");
    await fs.promises.mkdir(externalServerDir, { recursive: true });
    await fs.promises.writeFile(sentinel, "keep", "utf-8");
    await fs.promises.mkdir(path.join(cwd, "dist"), { recursive: true });
    await fs.promises.symlink(
      outside,
      path.join(cwd, "dist/linked-output"),
      "dir",
    );
    const config = await resolveProjectConfig(cwd, {
      output: {
        client: "dist/client",
        server: "dist/linked-output/server",
      },
      routing: { mode: "spa" },
    });
    const buildContext = await createBuildContext(config, cwd);

    await expect(
      utoopackAdapter.build({
        config,
        cwd,
        plan: buildContext.plan,
        hooks: [],
      }),
    ).rejects.toThrow(
      '[evjs] output.server output directory "dist/linked-output/server" must not traverse symbolic link "dist/linked-output".',
    );
    await expect(fs.promises.readFile(sentinel, "utf-8")).resolves.toBe("keep");
  });
});

describe("utoopackAdapter browser log forwarding config", () => {
  it("maps the resolved level into development config only", async () => {
    const cwd = await makeProject();
    const config = await resolveProjectConfig(cwd, {
      logging: { browserToTerminal: "warn" },
    });
    const { plan } = await createBuildContext(config, cwd);

    const development = await createUtoopackConfig(config, plan, cwd, []);
    expect(Reflect.get(development.devServer ?? {}, "browserToTerminal")).toBe(
      "warn",
    );

    const productionPlan = structuredClone(plan);
    productionPlan.mode = "production";
    const production = await createUtoopackConfig(
      config,
      productionPlan,
      cwd,
      [],
    );
    expect(Object.hasOwn(production.devServer ?? {}, "browserToTerminal")).toBe(
      false,
    );
  });
});

describe("utoopackAdapter dev", () => {
  it("unblocks an early server build with one initial client publication", async () => {
    utoopackMock.deferInitialClientBuild = true;
    const app = await startDevFixture(true);
    try {
      expect(app.outputs).toHaveLength(0);
      await app.clientBuild(false);
      expect(app.outputs).toHaveLength(1);
      expect(app.rebuildFlags).toEqual([false]);
      expect(app.onServerBundleReady).toHaveBeenCalledOnce();
      expect(app.onServerBundleReady).toHaveBeenCalledWith("commonjs");
      // Server rebuilds reuse the captured client output, even while a new
      // client write has not yet reached its completion callback.
      await fs.promises.writeFile(
        path.join(app.cwd, "dist/client/stats.json"),
        "null",
      );
      await app.serverBuild();
      expect(app.outputs).toHaveLength(2);
      expect(await app.html()).toContain('src="/root-old.js"');
    } finally {
      await app.controller.close();
    }
  });

  it("propagates a failed client publication and recovers on the next callback", async () => {
    let fail = true;
    const app = await startDevFixture(false, async (isRebuild) => {
      if (isRebuild && fail) throw new Error("publication failed");
    });
    try {
      await writeClientStats(app.cwd, ["root-new.js", "main.js"]);
      await expect(app.clientBuild()).rejects.toThrow("publication failed");
      expect(await app.html()).toContain('src="/root-old.js"');
      fail = false;
      await app.clientBuild();
      expect(await app.html()).toContain('src="/root-new.js"');
      expect(app.outputs).toHaveLength(2);
    } finally {
      await app.controller.close();
    }
  });

  it("automatically republishes HTML and metadata and recovers from incomplete client stats", async () => {
    const app = await startDevFixture();
    try {
      await expect.poll(() => app.outputs.length).toBe(1);
      const initialHtml = await app.html();
      expect(initialHtml).toContain('src="/root-old.js"');
      for (const stats of ['{"entrypoints":', '{"entrypoints":{}}']) {
        await fs.promises.writeFile(
          path.join(app.cwd, "dist/client/stats.json"),
          stats,
        );
        await expect(app.clientBuild()).rejects.toThrow();
        expect(await app.html()).toBe(initialHtml);
        expect(app.outputs).toHaveLength(1);
      }
      await writeClientStats(app.cwd, ["root-new.js", "main.js", "new.css"]);
      await app.clientBuild();
      await expect.poll(app.html).toContain('src="/root-new.js"');
      expect(await app.html()).not.toContain('src="/root-old.js"');
      const metadata = JSON.parse(
        await fs.promises.readFile(
          path.join(app.cwd, "dist/deployment-metadata.json"),
          "utf-8",
        ),
      );
      expect(metadata.documents[0].assets).toEqual({
        js: ["root-new.js", "main.js"],
        css: ["new.css"],
      });
      expect(app.rebuildFlags).toEqual([false, true]);
      expect(app.onServerBundleReady).not.toHaveBeenCalled();
    } finally {
      await app.controller.close();
    }
    await writeClientStats(app.cwd, ["root-after-close.js", "main.js"]);
    await app.clientBuild();
    expect(app.outputs).toHaveLength(2);
    expect(await app.html()).toContain('src="/root-new.js"');
  });

  it("publishes a combined Project batch once and restarts the API only for server changes", async () => {
    utoopackMock.deferInitialClientBuild = true;
    utoopackMock.deferInitialServerBuild = true;
    const app = await startDevFixture(true);
    try {
      await app.projectBuild(["client", "server"]);
      expect(app.onServerBundleReady).toHaveBeenCalledTimes(1);
      await writeClientStats(app.cwd, ["new.js", "main.js"]);
      await app.projectBuild(["client"]);
      expect(await app.html()).toContain('src="/new.js"');
      expect(app.onServerBundleReady).toHaveBeenCalledTimes(1);
      await app.projectBuild(["server"]);
      expect(app.onServerBundleReady).toHaveBeenCalledTimes(2);
      await app.projectBuild([]);
      expect(app.onServerBundleReady).toHaveBeenCalledTimes(2);
      expect(app.rebuildFlags).toEqual([false, true, true, true]);
      expect(app.clientOutputLocks).toEqual([true, true, true, true]);
    } finally {
      await app.controller.close();
    }
  });

  it("serves client output during an initial server diagnostic and starts the API after recovery", async () => {
    utoopackMock.deferInitialServerBuild = true;
    const app = await startDevFixture(true);
    try {
      await app.serverBuild("Missing module");
      expect(await app.html()).toContain('src="/root-old.js"');
      expect(app.onServerBundleUnavailable).toHaveBeenCalledWith(
        "Missing module",
      );
      expect(app.onServerBundleReady).not.toHaveBeenCalled();
      await app.serverBuild();
      expect(app.onServerBundleReady).toHaveBeenCalledOnce();
      expect(app.rebuildFlags).toEqual([false, true]);
    } finally {
      await app.controller.close();
    }
  });

  it("gates initial server publication and reuses accepted server facts for client rebuilds", async () => {
    utoopackMock.deferInitialServerBuild = true;
    const app = await startDevFixture(true);
    try {
      await writeClientStats(app.cwd, ["root-before-server.js", "main.js"]);
      await app.clientBuild();
      expect(app.outputs).toHaveLength(0);
      expect(app.onServerBundleReady).not.toHaveBeenCalled();
      await app.serverBuild();
      expect(app.outputs).toHaveLength(1);
      expect(app.rebuildFlags).toEqual([false]);
      const acceptedServer = structuredClone(app.outputs[0]?.server);
      expect(app.facts[0]?.emittedFiles?.client).toContain("main.js");
      const pendingStats = JSON.stringify({
        entrypoints: {
          server: { assets: ["server-pending.js"] },
          "page-server-index": { assets: ["page-pending.js"] },
        },
      });
      for (const [index, serverStats] of ["null", pendingStats].entries()) {
        await fs.promises.writeFile(
          path.join(app.cwd, "dist/server/stats.json"),
          serverStats,
        );
        const root = `root-client-${index}.js`;
        await writeClientStats(app.cwd, [root, "main.js"], index === 0);
        await app.clientBuild();
        await expect.poll(app.html).toContain(`src="/${root}"`);
        expect(app.outputs.at(-1)?.server).toEqual(acceptedServer);
        expect(app.onServerBundleReady).toHaveBeenCalledTimes(1);
      }
      expect(app.outputs).toHaveLength(3);
      expect(app.facts.at(-1)?.emittedFiles?.client).toBeUndefined();
    } finally {
      await app.controller.close();
    }
  });

  it("serializes automatic client publication with a concurrent server batch", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app = await startDevFixture(true, async (isRebuild) => {
      if (isRebuild) await gate;
    });
    try {
      await expect.poll(() => app.outputs.length).toBe(1);
      await writeClientStats(app.cwd, ["root-queued.js", "main.js"]);
      const clientPublication = app.clientBuild();
      await expect.poll(() => app.facts.length).toBe(2);
      const serverPublication = app.serverBuild();
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(app.facts).toHaveLength(2);
      expect(app.outputs).toHaveLength(1);
      release();
      await Promise.all([clientPublication, serverPublication]);
      expect(app.rebuildFlags).toEqual([false, true, true]);
      expect(app.outputs).toHaveLength(3);
      expect(app.onServerBundleReady).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await app.controller.close();
    }
  });

  it("runs client middleware through the shared public server", async () => {
    const port = await reserveClientDevMiddlewareUpstreamPort();
    const cwd = await makeProject();
    const config = await resolveProjectConfig(cwd, {
      dev: { port },
      routing: { mode: "spa" },
    });
    const buildContext = await createBuildContext(config, cwd);
    const origins: string[] = [];
    const controller = await utoopackAdapter.dev({
      config,
      cwd,
      signal: new AbortController().signal,
      plan: buildContext.plan,
      callbacks: createFrameworkCallbacks({
        config,
        cwd,
        ...buildContext,
      }),
      hooks: [],
      clientMiddlewares: [
        async (request, response, next, context) => {
          origins.push(context.origin);
          if (request.url === "/__middleware") {
            response.end("handled by Utoopack middleware");
            return;
          }
          await next();
        },
      ],
    });

    try {
      await expect(
        fetch(`${controller.origin}/__middleware`).then((response) =>
          response.text(),
        ),
      ).resolves.toBe("handled by Utoopack middleware");
      expect(controller.origin).toBe(`http://localhost:${port}`);
      expect(origins).toEqual([controller.origin]);
      const workerOptions = utoopackMock.startUtoopackDevSession.mock.calls.at(
        -1,
      )?.[0] as { server: { https: boolean; port: number } } | undefined;
      expect(workerOptions?.server.https).toBe(false);
      expect(workerOptions?.server.port).not.toBe(port);
    } finally {
      await controller.close();
    }
  });

  it("closes promptly while a server build waits for the initial client callback", async () => {
    utoopackMock.omitClientStats = true;
    const cwd = await makeProject();
    const config = await resolveProjectConfig(cwd, {
      routing: { mode: "spa" },
    });
    const buildContext = await createBuildContext(config, cwd);
    const controller = await utoopackAdapter.dev({
      config,
      cwd,
      signal: new AbortController().signal,
      plan: buildContext.plan,
      callbacks: createFrameworkCallbacks({
        config,
        cwd,
        ...buildContext,
      }),
      hooks: [],
    });

    const publishing = utoopackMock.startUtoopackDevSession.mock.calls
      .at(-1)?.[0]
      .onBuild?.({ kind: "server" });
    const rejected = expect(publishing).rejects.toThrow("aborted");
    await expect(
      Promise.race([
        controller.close(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("Utoopack close did not cancel stats")),
            750,
          ),
        ),
      ]),
    ).resolves.toBeUndefined();
    await rejected;
    expect(utoopackMock.sessionClose).toHaveBeenCalledOnce();
  });

  it("publishes completed server endpoint builds even when stats stay unchanged", async () => {
    const cwd = await makeProject();
    const config = await resolveProjectConfig(cwd, {
      dev: { port: await reserveClientDevMiddlewareUpstreamPort() },
      output: { client: "dist/client", server: "dist/server" },
      routing: { mode: "spa" },
    });
    const baseContext = await createBuildContext(config, cwd);
    const graph = structuredClone(baseContext.graph);
    const page = graph.pages.index;
    if (!page) throw new Error("Expected index Page.");
    page.render = "ssr";
    const plan = createBuildPlan(config, graph, { mode: "development" });
    const onServerBundleReady = vi.fn(async () => {});
    const onBuildOutput = vi.fn();
    const rebuildFlags: boolean[] = [];
    const callbacks = createFrameworkCallbacks({
      config,
      cwd,
      graph,
      plan,
      onBuildOutput,
      onServerBundleReady,
    });
    const controller = await utoopackAdapter.dev({
      config,
      cwd,
      signal: new AbortController().signal,
      plan,
      callbacks: {
        ...callbacks,
        async onBuildFacts(facts, options) {
          rebuildFlags.push(options.isRebuild);
          return callbacks.onBuildFacts(facts, options);
        },
      },
      hooks: [],
    });

    try {
      await waitForCondition(
        () =>
          onBuildOutput.mock.calls.length === 1 &&
          onServerBundleReady.mock.calls.length === 1,
        "Utoopack did not publish its initial server build facts",
      );
      expect(onBuildOutput.mock.calls[0]?.[0].server.renderers).toMatchObject({
        "page-server-index": {
          kind: "page-server",
          assets: { js: ["page-server-index.js"], css: [] },
        },
      });
      const onServerBuild =
        utoopackMock.startUtoopackDevSession.mock.calls.at(-1)?.[0].onBuild;
      if (!onServerBuild) throw new Error("Expected a server build callback.");
      const statsPath = path.join(cwd, "dist/server/stats.json");
      const statsBefore = await fs.promises.stat(statsPath, { bigint: true });
      await fs.promises.writeFile(
        path.join(cwd, "dist/server/page-server-index.js"),
        "// Updated Page implementation without changing the asset inventory.\n",
      );
      await onServerBuild({ kind: "server" });
      expect(onBuildOutput).toHaveBeenCalledTimes(2);
      expect(onServerBundleReady).toHaveBeenCalledTimes(2);
      const statsAfter = await fs.promises.stat(statsPath, { bigint: true });
      expect(statsAfter.mtimeNs).toBe(statsBefore.mtimeNs);

      await Promise.all(
        ["page-server-index.updated.js", "server-shared.updated.js"].map(
          (file) =>
            fs.promises.writeFile(path.join(cwd, "dist/server", file), ""),
        ),
      );
      await fs.promises.writeFile(
        statsPath,
        JSON.stringify({
          assets: [
            { name: "server.js" },
            { name: "page-server-index.updated.js" },
            { name: "server-shared.updated.js" },
          ],
          entrypoints: {
            server: {
              assets: [
                { name: "server.js" },
                { name: "server-shared.updated.js" },
              ],
            },
            "page-server-index": {
              assets: [
                { name: "page-server-index.updated.js" },
                { name: "server-shared.updated.js" },
              ],
            },
          },
        }),
      );

      await onServerBuild({ kind: "server" });
      expect(onBuildOutput).toHaveBeenCalledTimes(3);
      expect(onServerBundleReady).toHaveBeenCalledTimes(3);
      expect(onBuildOutput.mock.calls[2]?.[0].server.renderers).toMatchObject({
        "page-server-index": {
          kind: "page-server",
          assets: { js: ["page-server-index.updated.js"], css: [] },
        },
      });
      expect(rebuildFlags).toEqual([false, true, true]);
    } finally {
      await controller.close();
    }
  });

  it("emits canonical dev artifacts under the configured client output", async () => {
    const cwd = await makeProject();
    const config = await resolveProjectConfig(cwd, {
      output: {
        client: "custom-dist/client",
        server: "custom-dist/server",
      },
      routing: { mode: "spa" },
    });
    const buildContext = await createBuildContext(config, cwd, {
      distDir: "custom-dist",
    });
    const controller = await utoopackAdapter.dev({
      config,
      cwd,
      signal: new AbortController().signal,
      plan: buildContext.plan,
      callbacks: createFrameworkCallbacks({
        config,
        cwd,
        ...buildContext,
      }),
      hooks: [],
    });

    try {
      const metadataPath = path.join(
        cwd,
        "custom-dist/deployment-metadata.json",
      );
      const htmlPath = path.join(cwd, "custom-dist/client/index.html");
      await waitForCondition(
        () => fs.existsSync(metadataPath) && fs.existsSync(htmlPath),
        "Utoopack did not emit framework dev artifacts",
      );
      expect(fs.existsSync(path.join(cwd, "dist/manifest.json"))).toBe(false);
      expect(fs.existsSync(path.join(cwd, "custom-dist/manifest.json"))).toBe(
        false,
      );
    } finally {
      await controller.close();
    }
  });

  it("injects x-evjs-dev-page-render header for SPA server-rendered routes and strips spoofed headers", async () => {
    const http = await import("node:http");
    const seenHeaders: Array<{
      url: string | undefined;
      header: string | string[] | undefined;
    }> = [];
    const upstream = http.createServer((req, res) => {
      seenHeaders.push({
        url: req.url,
        header: req.headers["x-evjs-dev-page-render"],
      });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const upstreamAddress = upstream.address();
    if (!upstreamAddress || typeof upstreamAddress === "string") {
      throw new Error("Expected upstream TCP address");
    }

    const cwd = await makeProject();
    const devPort = await reserveClientDevMiddlewareUpstreamPort();
    const config = await resolveProjectConfig(cwd, {
      routing: { mode: "spa" },
      dev: { port: devPort },
    });
    const buildContext = await createBuildContext(config, cwd);
    const ssrPlan: BuildPlan = {
      ...buildContext.plan,
      dev: {
        ...buildContext.plan.dev,
        serverRenderedPagePaths: ["/dashboard"],
      },
    };

    const originalStart =
      utoopackMock.startUtoopackDevSession.getMockImplementation();
    utoopackMock.startUtoopackDevSession.mockImplementationOnce(() => ({
      ready: Promise.resolve({
        port: upstreamAddress.port,
        hostname: "127.0.0.1",
        clientPaths: [],
        spaHistoryFallbackUpdated: false,
      }),
      done: new Promise<void>(() => {}),
      failure: new Promise<never>(() => {}),
      throwIfFailed() {},
      close: utoopackMock.sessionClose,
    }));

    const controller = await utoopackAdapter.dev({
      config,
      cwd,
      signal: new AbortController().signal,
      plan: ssrPlan,
      callbacks: createFrameworkCallbacks({
        config,
        cwd,
        graph: buildContext.graph,
        plan: ssrPlan,
      }),
      hooks: [],
    });

    try {
      const ssrRes = await fetch(`${controller.origin}/dashboard`);
      expect(ssrRes.status).toBe(200);
      const spoofedRes = await fetch(`${controller.origin}/other`, {
        headers: { "x-evjs-dev-page-render": "1" },
      });
      expect(spoofedRes.status).toBe(200);

      expect(seenHeaders).toEqual([
        { url: "/dashboard", header: "1" },
        { url: "/other", header: undefined },
      ]);
    } finally {
      if (originalStart) {
        utoopackMock.startUtoopackDevSession.mockImplementation(originalStart);
      }
      await controller.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
async function createBuildContext(
  config: ResolvedConfig<ConfigComplete>,
  cwd: string,
  options: { distDir?: string } = {},
) {
  const analysis = await createCoreGraph(config, cwd);
  return {
    graph: analysis.graph,
    plan: createBuildPlan(config, analysis.graph, {
      mode: "development",
      distDir: options.distDir,
    }),
  };
}
