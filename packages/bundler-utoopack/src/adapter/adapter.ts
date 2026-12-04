/**
 * Utoopack bundler adapter.
 *
 * Implements the BundlerAdapter interface using @utoo/pack's
 * programmatic `build()` and `dev()` APIs. Utoopack handles
 * "use server" directives natively — no custom loader or child
 * compiler is needed.
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import type {
  BundlerAdapter,
  BundlerAnalyzeContext,
  BundlerBuildContext,
  BundlerBuildFacts,
  BundlerBuildFactsDisposition,
  BundlerDevContext,
  BundlerDevController,
  ClientDevMiddlewareServerHandle,
  ClientDevMiddlewareTlsCredentials,
  ResolvedBuildOutputPaths,
} from "@evjs/ev/_internal/build";
import {
  assertSafeBuildOutputPaths,
  reserveClientDevMiddlewareUpstreamPort,
  resolveBuildOutputPaths,
  resolveClientDevMiddlewareTlsCredentials,
  startClientDevMiddlewareServer,
} from "@evjs/ev/_internal/build";
import type { ResolvedConfig } from "@evjs/ev/config";
import type { ClientDevMiddleware } from "@evjs/ev/plugin";
import { pageRoutePathToRegExp } from "@evjs/shared";
import type { BuildPlan } from "@evjs/shared/manifest";
import { getLogger } from "@logtape/logtape";
import type { ConfigComplete } from "@utoo/pack";
import { markUtoopackProcessForBuild } from "./development/dev-process-mode.js";
import { startUtoopackDevSession } from "./development/dev-session.js";
import type { UtoopackDevSessionHandle } from "./development/dev-worker-client.js";
import { runUtoopackBuild } from "./execution/utoopack.js";
import { UtoopackManifestGenerator } from "./output/manifest-generator.js";
import { assertSafeUtoopackCleanOutput } from "./output/output-paths.js";

const logger = getLogger(["evjs", "bundler-utoopack"]);
const DEV_PAGE_RENDER_PROXY_HEADER = "x-evjs-dev-page-render";
const require = createRequire(import.meta.url);
const { version: utoopackVersion } = require("@utoo/pack/package.json") as {
  version: string;
};
type UtoopackRuntime = Pick<typeof import("@utoo/pack"), "build">;

async function createUtoopackSelfSignedCertificate(): Promise<
  ClientDevMiddlewareTlsCredentials | undefined
> {
  const { createSelfSignedCertificate } =
    require("@utoo/pack/cjs/utils/mkcert.js") as {
      createSelfSignedCertificate(
        host?: string,
      ): Promise<{ key: string; cert: string } | undefined>;
    };
  const certificate = await createSelfSignedCertificate("localhost");
  if (!certificate) return undefined;
  return {
    key: await fs.promises.readFile(certificate.key),
    cert: await fs.promises.readFile(certificate.cert),
  };
}

async function cleanServerOutput(
  cwd: string,
  outputPaths: ResolvedBuildOutputPaths,
) {
  await assertSafeBuildOutputPaths(cwd, outputPaths);
  await fs.promises.rm(outputPaths.serverDir, {
    recursive: true,
    force: true,
  });
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  if (signal.aborted) {
    return Promise.reject(
      new Error("[evjs] Utoopack development startup was aborted."),
    );
  }
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      "abort",
      () =>
        reject(new Error("[evjs] Utoopack development startup was aborted.")),
      { once: true },
    );
  });
}

function requireUtoopack(): UtoopackRuntime {
  // @utoo/pack's import condition targets ESM .js files; Node 18 parses them as CJS.
  return require("@utoo/pack") as UtoopackRuntime;
}

export const utoopackAdapter: BundlerAdapter<ConfigComplete> = {
  name: "utoopack",
  devClientListener: {
    createSelfSignedCertificate: createUtoopackSelfSignedCertificate,
  },
  capabilities: {
    build: {
      server: true,
      rsc: false,
      ppr: false,
    },
    dev: {
      clientMiddleware: true,
      spaPageChanges: true,
    },
  },
  async build(
    ctx: BundlerBuildContext<ConfigComplete>,
  ): Promise<BundlerBuildFacts> {
    markUtoopackProcessForBuild();
    const { addWatchFile, config, cwd, hooks, plan } = ctx;
    const { createUtoopackConfig } = await import("./config/create-config.js");
    const utoopackConfig = await createUtoopackConfig(
      config,
      plan,
      cwd,
      hooks,
      addWatchFile,
    );

    logger.info`Using @utoo/pack@${utoopackVersion}.`;
    logger.info`Building for production with utoopack...`;

    const outputPaths = resolveBuildOutputPaths(cwd, plan);
    await cleanServerOutput(cwd, outputPaths);

    await assertSafeUtoopackCleanOutput(cwd, utoopackConfig, outputPaths);

    await runUtoopackBuild(requireUtoopack(), utoopackConfig, cwd);
    if (!plan.entries.some((entry) => entry.environment === "client")) {
      await fs.promises.rm(outputPaths.clientDir, {
        recursive: true,
        force: true,
      });
    }

    logger.info`Collecting utoopack build facts...`;
    const generator = new UtoopackManifestGenerator(cwd, plan);

    logger.info`Build complete!`;
    return generator.collectBuildFacts();
  },

  async analyze(ctx: BundlerAnalyzeContext<ConfigComplete>) {
    const { captureUtoopackAnalysis } = await import("./execution/analyze.js");
    return captureUtoopackAnalysis(ctx);
  },

  async dev(
    ctx: BundlerDevContext<ConfigComplete>,
  ): Promise<BundlerDevController> {
    return startUtoopackDev(ctx);
  },
};

async function startUtoopackDev(
  ctx: BundlerDevContext<ConfigComplete>,
): Promise<UtoopackDevController> {
  const { addWatchFile, callbacks, config, cwd, hooks, plan, signal } = ctx;
  throwIfUtoopackDevAborted(signal);
  const {
    createSpaDocumentMatcher,
    createUtoopackConfig,
    getSpaHistoryFallbackRuleIndex,
  } = await import("./config/create-config.js");
  throwIfUtoopackDevAborted(signal);
  const utoopackConfig = await createUtoopackConfig(
    config,
    plan,
    cwd,
    hooks,
    addWatchFile,
  );
  throwIfUtoopackDevAborted(signal);
  const outputPaths = resolveBuildOutputPaths(cwd, plan);
  const userClientMiddlewares = ctx.clientMiddlewares ?? [];
  const devPageRenderMiddleware = createDevPageRenderProxyMiddleware(
    config,
    plan,
  );
  const clientMiddlewares = devPageRenderMiddleware
    ? [devPageRenderMiddleware, ...userClientMiddlewares]
    : [...userClientMiddlewares];
  const getDocument = ctx.getSpaDocument;
  if (
    getDocument &&
    getSpaHistoryFallbackRuleIndex(utoopackConfig) !== undefined
  ) {
    const matches = createSpaDocumentMatcher(plan);
    clientMiddlewares.push(async (request, response, next) => {
      const pathname = getDevRequestPathname(request.url);
      const document = getDocument();
      if (
        !document ||
        !pathname ||
        !matches(pathname) ||
        request.headers.range ||
        (request.method !== "GET" && request.method !== "HEAD")
      )
        return next();
      // A native static response can stat the previous HTML, then stream its
      // replacement. The committed buffer supplies both the length and body.
      response.writeHead(200, {
        "cache-control": "no-store",
        "content-length": document.length,
        "content-type": "text/html; charset=utf-8",
      });
      response.end(request.method === "HEAD" ? undefined : document);
    });
  }
  const usePublicListener =
    Boolean(ctx.clientListener) || clientMiddlewares.length > 0;
  const internalPort = usePublicListener
    ? await reserveClientDevMiddlewareUpstreamPort()
    : config.dev.port;

  logger.info`Using @utoo/pack@${utoopackVersion}.`;
  logger.info`Starting development server with utoopack...`;
  await assertSafeUtoopackCleanOutput(cwd, utoopackConfig, outputPaths);
  throwIfUtoopackDevAborted(signal);

  const session = startUtoopackDevSession({
    cwd,
    config: utoopackConfig,
    onBuild(publication) {
      switch (publication.kind) {
        case "client":
          return controller.processClientBuild(publication.context.isRebuild);
        case "server":
          return controller.processServerBuild(publication.diagnostic);
        case "project":
          return controller.processProjectBuild(publication.changedTargets);
      }
    },
    onServerError(error) {
      logger.error`Failed to process Utoopack server rebuild: ${error}`;
    },
    spaHistoryFallbackRuleIndex: getSpaHistoryFallbackRuleIndex(utoopackConfig),
    server: {
      port: internalPort,
      https: usePublicListener ? false : config.dev.https !== false,
      hostname: usePublicListener ? "127.0.0.1" : "0.0.0.0",
      logServerInfo: false,
    },
  });
  const controller = new UtoopackDevController({
    cwd,
    plan,
    session,
    onBuildFacts: callbacks.onBuildFacts,
    onServerBundleReady: callbacks.onServerBundleReady,
    onServerBundleUnavailable: callbacks.onServerBundleUnavailable,
  });
  if (signal.aborted) {
    void controller
      .close()
      .catch(
        (error) =>
          logger.error`Failed to close aborted Utoopack dev session: ${error}`,
      );
  } else {
    signal.addEventListener(
      "abort",
      () => {
        void controller
          .close()
          .catch(
            (error) =>
              logger.error`Failed to close aborted Utoopack dev session: ${error}`,
          );
      },
      { once: true },
    );
  }

  try {
    const ready = await Promise.race([
      session.ready,
      session.failure,
      waitForAbort(signal),
    ]);
    const target = {
      signal,
      middlewares: clientMiddlewares,
      upstream: {
        hostname: ready.hostname === "0.0.0.0" ? "127.0.0.1" : ready.hostname,
        port: ready.port,
      },
    };
    if (ctx.clientListener) {
      const detach = ctx.clientListener.attach(target);
      await controller.attachClientMiddlewareServer({
        close: async () => detach(),
      });
      controller.setOrigin(ctx.clientListener.origin);
    } else if (usePublicListener) {
      const tls = await resolveClientDevMiddlewareTlsCredentials(
        cwd,
        config.dev.https,
        createUtoopackSelfSignedCertificate,
      );
      const middlewareServer = await startClientDevMiddlewareServer({
        tls,
        port: config.dev.port,
        ...target,
      });
      await controller.attachClientMiddlewareServer(middlewareServer);
      controller.setOrigin(middlewareServer.origin);
    } else {
      controller.setOrigin(
        formatDevServerOrigin(config, ready.port, ready.hostname),
      );
    }
    const fallbackUpdated = ready.spaHistoryFallbackUpdated;
    if (ready.port !== internalPort) {
      const fallbackStatus = fallbackUpdated
        ? " The SPA fallback now targets the actual dev server."
        : "";
      logger.warn`Reserved client port ${internalPort} became unavailable during startup; Utoopack is listening on ${ready.port}.${fallbackStatus}`;
    }

    session.throwIfFailed();
    return controller;
  } catch (error) {
    try {
      await controller.close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "[evjs] Utoopack development startup failed and cleanup also failed.",
        { cause: error },
      );
    }
    throw error;
  }
}

function throwIfUtoopackDevAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  throw new Error("[evjs] Utoopack development startup was aborted.");
}

function createDevPageRenderProxyMiddleware(
  config: ResolvedConfig<ConfigComplete>,
  plan: BuildPlan,
): ClientDevMiddleware | undefined {
  if (
    config.routing?.mode === "mpa" ||
    plan.dev.serverRenderedPagePaths.length === 0
  ) {
    return undefined;
  }

  const matchers = [...new Set(plan.dev.serverRenderedPagePaths)].map(
    (routePath) => pageRoutePathToRegExp(normalizeRoutePath(routePath)),
  );
  return async (request, _response, next) => {
    const pathname = getDevRequestPathname(request.url);
    if (pathname && matchers.some((matcher) => matcher.test(pathname))) {
      request.headers[DEV_PAGE_RENDER_PROXY_HEADER] = "1";
    } else {
      delete request.headers[DEV_PAGE_RENDER_PROXY_HEADER];
    }
    await next();
  };
}

function normalizeRoutePath(routePath: string): string {
  if (!routePath.startsWith("/")) return `/${routePath}`;
  return routePath.replace(/\/+$/, "") || "/";
}

function getDevRequestPathname(
  requestUrl: string | undefined,
): string | undefined {
  if (!requestUrl) return undefined;
  try {
    return new URL(requestUrl, "http://localhost").pathname;
  } catch {
    return undefined;
  }
}

function hasRuntimeServerEntry(plan: BuildPlan): boolean {
  return plan.entries.some(
    (entry) =>
      entry.environment === "server" && entry.kind === "server-runtime",
  );
}

function hasServerEntries(plan: BuildPlan): boolean {
  return plan.entries.some((entry) => entry.environment === "server");
}

function formatDevServerOrigin(
  config: ResolvedConfig<ConfigComplete>,
  port: number,
  hostname = "localhost",
): string {
  const protocol = config.dev.https ? "https" : "http";
  const host = hostname === "0.0.0.0" ? "localhost" : hostname;
  return `${protocol}://${host}:${port}`;
}

class UtoopackDevController implements BundlerDevController {
  origin = "";
  readonly done: Promise<void>;
  private clientMiddlewareServer?: Pick<
    ClientDevMiddlewareServerHandle,
    "close"
  >;
  private devWorkQueue: Promise<void> = Promise.resolve();
  private hasEmittedDevArtifacts = false;
  private acceptedFacts: BundlerBuildFacts | undefined;
  private clientFacts: BundlerBuildFacts = { clientEntryAssets: {} };
  private readonly clientFactsReady: Promise<void>;
  private resolveClientFactsReady!: () => void;
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private readonly closingController = new AbortController();
  private rejectClientMiddlewareFailure!: (error: unknown) => void;

  constructor(
    private readonly options: {
      cwd: string;
      plan: BuildPlan;
      session: UtoopackDevSessionHandle;
      onBuildFacts: BundlerDevContext<ConfigComplete>["callbacks"]["onBuildFacts"];
      onServerBundleReady: BundlerDevContext<ConfigComplete>["callbacks"]["onServerBundleReady"];
      onServerBundleUnavailable?: BundlerDevContext<ConfigComplete>["callbacks"]["onServerBundleUnavailable"];
    },
  ) {
    this.clientFactsReady = Promise.race([
      new Promise<void>((resolve) => {
        this.resolveClientFactsReady = resolve;
      }),
      options.session.failure,
      waitForAbort(this.closingController.signal),
    ]);
    void this.clientFactsReady.catch(() => {});
    if (!options.plan.entries.some((entry) => entry.environment === "client")) {
      this.resolveClientFactsReady();
    }
    const clientMiddlewareFailure = new Promise<never>((_resolve, reject) => {
      this.rejectClientMiddlewareFailure = reject;
    });
    void clientMiddlewareFailure.catch(() => {});
    this.done = Promise.race([options.session.done, clientMiddlewareFailure]);
    void this.done.catch(() => {});
  }

  setOrigin(origin: string): void {
    this.origin = origin;
  }

  async attachClientMiddlewareServer(
    server: Pick<ClientDevMiddlewareServerHandle, "close"> &
      Partial<Pick<ClientDevMiddlewareServerHandle, "failure">>,
  ): Promise<void> {
    if (this.clientMiddlewareServer) {
      await server.close();
      throw new Error(
        "[evjs] Utoopack client middleware server was attached more than once.",
      );
    }
    if (this.closePromise || this.closed) {
      await server.close();
      throw new Error(
        "[evjs] Utoopack client middleware server started after the development session began closing.",
      );
    }
    this.clientMiddlewareServer = server;
    void server.failure?.catch(this.rejectClientMiddlewareFailure);
  }

  async close(): Promise<void> {
    this.closePromise ??= (async () => {
      this.closed = true;
      this.closingController.abort();
      const errors: unknown[] = [];
      try {
        await this.clientMiddlewareServer?.close();
      } catch (error) {
        errors.push(error);
      }
      try {
        await this.options.session.close();
      } catch (error) {
        errors.push(error);
      }
      try {
        await this.devWorkQueue;
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, "[evjs] Failed to stop Utoopack dev.");
      }
    })();
    return this.closePromise;
  }

  processProjectBuild(targets: ("client" | "server")[]): Promise<void> {
    return this.enqueueDevWork(async () => {
      if (this.closed) return;
      const stats = new UtoopackManifestGenerator(
        this.options.cwd,
        this.options.plan,
      );
      if (!this.acceptedFacts || targets.includes("client")) {
        this.clientFacts = await stats.collectBuildFacts({
          environment: "client",
        });
      }
      const refreshServer = !this.acceptedFacts || targets.includes("server");
      const serverFacts = refreshServer
        ? await stats.collectBuildFacts({ environment: "server" })
        : this.acceptedFacts;
      // Explicit native writes can regenerate HTML even when neither side changed.
      await this.publishBuildFacts(
        this.combineFacts(serverFacts),
        refreshServer,
        true,
      );
    });
  }

  processServerBuild(diagnostic?: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    return this.enqueueDevWork(async () => {
      await this.clientFactsReady;
      if (this.closed) return;
      const serverFacts = await new UtoopackManifestGenerator(
        this.options.cwd,
        this.options.plan,
      ).collectBuildFacts({ environment: "server" });
      const disposition = await this.publishBuildFacts(
        this.combineFacts(serverFacts),
        diagnostic === undefined,
      );
      if (diagnostic && disposition === "published" && !this.closed) {
        this.options.onServerBundleUnavailable?.(diagnostic);
      }
    });
  }

  async processClientBuild(isRebuild: boolean): Promise<void> {
    if (this.closed) return;
    // Capture only the output owned by this callback, while Utoopack holds its
    // write queue. Server callbacks independently own their server snapshot.
    this.clientFacts = await new UtoopackManifestGenerator(
      this.options.cwd,
      this.options.plan,
    ).collectBuildFacts({ environment: "client" });
    this.resolveClientFactsReady();
    return this.enqueueDevWork(async () => {
      if (this.closed) return;
      // The native server endpoint owns the first publication and API ACK.
      if (hasServerEntries(this.options.plan) && !this.acceptedFacts) return;
      if (!isRebuild && this.acceptedFacts) return;
      await this.publishBuildFacts(
        this.combineFacts(this.acceptedFacts),
        false,
        true,
      );
    });
  }

  private combineFacts(serverFacts?: BundlerBuildFacts): BundlerBuildFacts {
    return {
      ...serverFacts,
      ...this.clientFacts,
      emittedFiles: {
        ...(serverFacts?.emittedFiles?.server
          ? { server: serverFacts.emittedFiles.server }
          : {}),
        ...this.clientFacts.emittedFiles,
      },
    };
  }

  private async publishBuildFacts(
    facts: BundlerBuildFacts,
    notifyServerReady: boolean,
    clientOutputLocked = false,
  ): Promise<BundlerBuildFactsDisposition> {
    if (this.closed) return "discarded";
    const disposition = await this.options.onBuildFacts(facts, {
      isRebuild: this.hasEmittedDevArtifacts,
      ...(clientOutputLocked ? { clientOutputLocked: true } : {}),
    });
    if (disposition === "published") {
      this.hasEmittedDevArtifacts = true;
      if (
        notifyServerReady &&
        hasRuntimeServerEntry(this.options.plan) &&
        !this.closed
      ) {
        await this.options.onServerBundleReady("commonjs");
      }
      this.acceptedFacts = facts;
    }
    return disposition;
  }

  private enqueueDevWork<T>(work: () => Promise<T>): Promise<T> {
    const result = this.devWorkQueue.then(work);
    this.devWorkQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
