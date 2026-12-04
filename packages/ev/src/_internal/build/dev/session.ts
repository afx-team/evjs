import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { BuildPlan, CoreGraph } from "@evjs/shared/manifest";
import { getLogger } from "@logtape/logtape";
import { execa } from "execa";
import type { ResolvedFrameworkConfig } from "../../../config/index.js";
import type {
  HtmlDocument,
  PluginSetupContext,
} from "../../../plugin/index.js";
import type {
  BundlerAdapter,
  BundlerDevController,
} from "../bundler/contracts.js";
import {
  preflightBundlerBuild,
  preflightBundlerDev,
} from "../bundler/contracts.js";
import { createBuildResult } from "../output/build-result.js";
import {
  createFrameworkOutputSnapshot,
  linkAndEmitBuildOutput,
} from "../output/framework-output.js";
import {
  type createFrameworkRuntime,
  serializeFrameworkRuntimeExpression,
} from "../output/framework-runtime.js";
import {
  collectClientDevMiddlewares,
  collectPluginHooks,
  rethrowAfterCleanup,
  runAfterBuildHooks,
  runDevServerReadyHooks,
  runDisposeHooks,
} from "../plugins/lifecycle.js";
import { DevApiProcessController } from "./api-process.js";
import type { DevClientListener } from "./client-middleware-server.js";
import { addDevSessionScript } from "./client-session-reload.js";
import type { PreparedDevRevision } from "./revision.js";
import {
  API_READY_MARKER,
  type ApiProcess,
  type DevRuntimeRelease,
  findDevServerBundlePath,
  forwardApiOutput,
  stopApiProcess,
  waitForApiReady,
  writeDevDistLock,
} from "./runtime.js";
import {
  type DevServerGateway,
  startDevServerGateway,
} from "./server-gateway.js";
import {
  type DevSpaPageChange,
  hasCompiledSpaPageChange,
} from "./spa-pages.js";

const logger = getLogger(["evjs", "ev"]);
const DEV_PAGE_RENDER_PROXY_HEADER = "x-evjs-dev-page-render";
const SPA_PAGE_COMPILE_TIMEOUT_MS = 10_000;

type MutablePluginSetupContext<TBundlerCfg> = Omit<
  PluginSetupContext<TBundlerCfg>,
  "config"
> & {
  config: ResolvedFrameworkConfig<TBundlerCfg>;
};

export interface StartDevSessionOptions<TBundlerCfg> {
  readonly bundler: BundlerAdapter<TBundlerCfg>;
  readonly config: ResolvedFrameworkConfig<TBundlerCfg>;
  readonly cwd: string;
  readonly clientListener?: Pick<
    DevClientListener,
    "origin" | "attach" | "refreshDocument"
  >;
  readonly flags?: PluginSetupContext<TBundlerCfg>["flags"];
  readonly graph: CoreGraph;
  readonly plan: BuildPlan;
  readonly pluginStates?: ReadonlyMap<string, unknown>;
  readonly registerExitCleanup: (cleanup: () => void) => () => void;
  readonly registerWatchFile: (file: string) => void;
}

export interface DevSession<T = unknown> {
  readonly done: Promise<void>;
  readonly origin: string;
  /** Notify this active Session's plugins that its client listener is ready. */
  activate(): Promise<void>;
  refreshSpaPages(
    revision: PreparedDevRevision<T>,
    change: DevSpaPageChange,
    publish: () => Promise<void>,
  ): Promise<boolean>;
  close(): Promise<void>;
}

interface DevApiRuntimeState<TBundlerCfg> {
  readonly config: ResolvedFrameworkConfig<TBundlerCfg>;
  readonly frameworkRuntime:
    | ReturnType<typeof createFrameworkRuntime>
    | undefined;
  readonly plan: BuildPlan;
  readonly selfContainedApiEntry: boolean;
  readonly serverEntry: string | undefined;
}

/**
 * Own one compiler and plugin lifetime. A compatible SPA can advance the
 * framework output snapshot after its marked entry finishes compiling.
 */
export async function startDevSession<TBundlerCfg>(
  options: StartDevSessionOptions<TBundlerCfg>,
): Promise<DevSession<TBundlerCfg>> {
  const abortController = new AbortController();
  let closing = false;
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let outputQueue: Promise<void> = Promise.resolve();
  let apiQueue: Promise<void> = Promise.resolve();
  let frameworkRuntime: ReturnType<typeof createFrameworkRuntime> | undefined;
  let serverEntry: string | undefined;
  let selfContainedApiEntry = false;
  let activeApiDigest: string | undefined;
  let acceptedApiPage:
    | {
        process: ApiProcess;
        runtime: ReturnType<typeof createFrameworkRuntime>;
      }
    | undefined;
  let controller: BundlerDevController | undefined;
  let apiGateway: DevServerGateway | undefined;
  let releaseDistLock: DevRuntimeRelease | undefined;
  let unregisterDistExitCleanup = () => {};
  let pluginContextRetired = false;
  let activationPromise: Promise<void> | undefined;
  const canRefreshSpaPages =
    options.bundler.capabilities.dev?.spaPageChanges === true &&
    options.config.routing?.mode === "spa" &&
    options.config.dev.proxy.length === 0 &&
    options.plan.html.length === 1 &&
    options.plan.html[0]?.fileName === "index.html" &&
    options.config.plugins.length === 0 &&
    options.graph.serverFunctions.length === 0 &&
    Object.values(options.graph.pages).every((page) => page.render === "csr");
  let spaDocument: Buffer | undefined;
  let snapshot: Pick<
    StartDevSessionOptions<TBundlerCfg>,
    "graph" | "plan" | "config"
  > = options;
  let replacingSpaSession = false;
  let pageChange:
    | {
        revision: PreparedDevRevision<TBundlerCfg>;
        change: DevSpaPageChange;
        result: Promise<boolean>;
        settle: (accepted: boolean) => void;
        claim: () => void;
      }
    | undefined;

  const installedPluginIds = new Set(
    options.config.plugins.map((plugin) => plugin.id),
  );
  const pluginContext: MutablePluginSetupContext<TBundlerCfg> = {
    mode: "development",
    cwd: options.cwd,
    config: options.config,
    flags: options.flags,
    logger,
    hasPlugin(pluginId) {
      return installedPluginIds.has(pluginId);
    },
    getPluginIRState<TState = unknown>(pluginId: string): TState | undefined {
      return options.pluginStates?.get(pluginId) as TState | undefined;
    },
    addWatchFile(file) {
      if (pluginContextRetired || closing) return;
      options.registerWatchFile(path.resolve(options.cwd, file));
    },
  };

  const hooks = await collectPluginHooks(
    options.config.plugins,
    pluginContext,
    () => {
      pluginContextRetired = true;
    },
    options.pluginStates,
  );

  const listener = options.clientListener;
  let sessionId: string = randomUUID();
  const outputHooks = listener
    ? [
        ...hooks,
        {
          transformHtml: (doc: HtmlDocument) =>
            addDevSessionScript(doc, sessionId),
        },
      ]
    : hooks;
  const expectedApiExits = new WeakSet<ApiProcess>();
  const apiProcessController = new DevApiProcessController<ApiProcess>({
    expectExit(process) {
      expectedApiExits.add(process);
    },
    requestStop(process) {
      process.kill();
    },
    stop: stopApiProcess,
  });

  const restartApiServer = async (
    state: DevApiRuntimeState<TBundlerCfg>,
    format?: "commonjs",
  ): Promise<boolean> => {
    if (closing) return false;
    const serverBundlePath = await findDevServerBundlePath(
      options.cwd,
      state.plan.output.serverDir,
      state.serverEntry,
    );
    if (!serverBundlePath || closing) return false;
    const digest = state.selfContainedApiEntry
      ? createHash("sha256")
          .update(await readFile(serverBundlePath))
          .digest("hex")
      : undefined;
    // Native can report both targets after recovering from a temporarily
    // missing browser import. A verified one-file API already has this runtime.
    if (
      acceptedApiPage &&
      apiProcessController.process === acceptedApiPage.process &&
      digest &&
      digest === activeApiDigest &&
      isDeepStrictEqual(acceptedApiPage.runtime, state.frameworkRuntime)
    ) {
      acceptedApiPage = undefined;
      apiGateway?.resume();
      return true;
    }
    acceptedApiPage = undefined;

    if (!apiGateway) {
      throw new Error("[evjs] The API development gateway is not running.");
    }
    const gateway = apiGateway;
    const serverPort = gateway.upstreamPort;
    const devRootDir = path.resolve(options.cwd, state.plan.distDir);
    const bootstrapPath = path.join(devRootDir, "_dev_start.cjs");
    // Match Node's imported CommonJS default without scanning the bundled
    // source for synthetic named exports. The app only consumes the default.
    const loadServerEntry =
      format === "commonjs" && !serverBundlePath.endsWith(".mjs")
        ? `{ default: require(${JSON.stringify(serverBundlePath)}) }`
        : `await import(${JSON.stringify(pathToFileURL(serverBundlePath).href)})`;
    const { writeOwnedOutputFile } = await import(
      "../output/owned-file-output.js"
    );
    await writeOwnedOutputFile(
      options.cwd,
      bootstrapPath,
      [
        `(async () => {`,
        `const path = require("node:path");`,
        `const { pathToFileURL } = require("node:url");`,
        `globalThis.__EVJS_FRAMEWORK_RUNTIME__ = ${serializeFrameworkRuntimeExpression(state.frameworkRuntime)};`,
        `globalThis.__EVJS_DEV_PAGE_RENDER_PROXY_HEADER__ = ${JSON.stringify(DEV_PAGE_RENDER_PROXY_HEADER)};`,
        `const serverDir = path.dirname(${JSON.stringify(serverBundlePath)});`,
        `globalThis.__EVJS_SERVER_MODULE_LOADER__ = async (asset) => { const mod = await import(pathToFileURL(path.resolve(serverDir, asset)).href); const nested = mod && typeof mod.default === "object" ? mod.default : undefined; return nested && ("default" in nested || "render" in nested) ? nested : mod; };`,
        ...(canRefreshSpaPages
          ? [
              'process.on("message", message => { if (message?.type === "evjs-page-runtime") { globalThis.__EVJS_FRAMEWORK_RUNTIME__ = message.runtime; process.send({ type: "evjs-page-runtime-ready", id: message.id }); } });',
              // The metadata channel must not keep a drained API child alive.
              "process.channel?.unref();",
            ]
          : []),
        `const serverModule = ${loadServerEntry};`,
        `const handler = serverModule.default?.default ?? serverModule.default ?? serverModule;`,
        `const { serve } = require("@evjs/ev/_internal/server/node");`,
        `const server = serve({ fetch: handler.fetch }, { port: ${serverPort}, host: "127.0.0.1", https: ${JSON.stringify(state.config.server.dev.https ?? false)} });`,
        `const ready = () => console.log(${JSON.stringify(API_READY_MARKER)});`,
        `if (server.listening) ready(); else server.once("listening", ready);`,
        `server.once("error", (err) => { console.error(err); process.exit(1); });`,
        `})().catch((err) => { console.error(err); process.exit(1); });`,
      ].join("\n"),
      "Dev server bootstrap output",
    );

    if (closing) return false;
    // Stop admitting requests and let the previous process finish the ones
    // already forwarded before releasing its listener. This rejects only once
    // the gateway is closed, which also means the Session is closing.
    await gateway.suspend();
    if (closing) return false;
    if (apiProcessController.process) logger.info`Restarting API server...`;
    logger.info`Server bundle detected, starting API...`;
    try {
      await gateway.releaseUpstreamPort();
      await apiProcessController.replace(() => {
        if (closing) {
          throw new Error("[evjs] API process startup was aborted.");
        }
        const child = execa("node", [bootstrapPath], {
          stdio: ["inherit", "pipe", "pipe"],
          ipc: canRefreshSpaPages,
          env: { ...process.env, NODE_ENV: "development" },
        });
        forwardApiOutput(child);
        child.catch((error) => {
          if (expectedApiExits.has(child)) return;
          if (apiProcessController.clearUnexpectedExit(child)) {
            gateway.fail(error);
            logger.error`API server process exited unexpectedly: ${error}`;
          }
        });
        return child;
      }, waitForApiReady);
      if (closing) return false;
      gateway.resume();
      activeApiDigest = digest;
    } catch (error) {
      gateway.fail(error);
      throw error;
    }

    logger.info`${[
      "API server listening at:",
      ...formatDevServerAddresses(gateway.origin),
    ].join("\n")}`;
    return true;
  };

  const close = async (): Promise<void> => {
    closePromise ??= (async () => {
      if (closed) return;
      closing = true;
      pageChange?.settle(false);
      abortController.abort();
      pluginContextRetired = true;
      const errors: unknown[] = [];

      // Release requests waiting for readiness before waiting for API work.
      // The bundler close then guarantees no new callbacks can enter.
      try {
        await apiGateway?.close();
      } catch (error) {
        errors.push(error);
      }
      try {
        await apiProcessController.stop();
      } catch (error) {
        errors.push(error);
      }
      try {
        await controller?.close();
      } catch (error) {
        errors.push(error);
      }
      try {
        await outputQueue;
        await apiQueue;
      } catch (error) {
        errors.push(error);
      }
      if (activationPromise) {
        try {
          await activationPromise;
        } catch {
          // The activation caller owns the authoritative hook failure.
        }
      }
      try {
        await releaseDistLock?.();
      } catch (error) {
        errors.push(error);
      } finally {
        unregisterDistExitCleanup();
      }
      try {
        await runDisposeHooks(hooks, pluginContext);
      } catch (error) {
        errors.push(error);
      }
      closed = true;

      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, "[evjs] Failed to close dev session.");
      }
    })();
    return closePromise;
  };

  try {
    preflightBundlerBuild(options.bundler, options.plan);
    const clientMiddlewares = await collectClientDevMiddlewares(
      hooks,
      pluginContext,
      abortController.signal,
    );
    preflightBundlerDev(options.bundler, {
      clientMiddleware: clientMiddlewares.length > 0,
    });
    releaseDistLock = await writeDevDistLock(options.cwd, options.plan.distDir);
    unregisterDistExitCleanup = options.registerExitCleanup(() =>
      releaseDistLock?.sync(),
    );

    if (options.plan.entries.some((entry) => entry.kind === "server-runtime")) {
      apiGateway = await startDevServerGateway({
        // Match the child process's inherited base for relative TLS paths.
        cwd: process.cwd(),
        port: options.config.server.dev.port,
        https: options.config.server.dev.https,
        signal: abortController.signal,
      });
    }

    controller = await options.bundler.dev({
      config: options.config,
      cwd: options.cwd,
      hooks,
      plan: options.plan,
      signal: abortController.signal,
      clientMiddlewares,
      getSpaDocument: canRefreshSpaPages ? () => spaDocument : undefined,
      clientListener: listener && {
        origin: listener.origin,
        attach: (target) => listener.attach({ ...target, sessionId }),
      },
      addWatchFile(file) {
        if (closing) return;
        options.registerWatchFile(path.resolve(options.cwd, file));
      },
      callbacks: {
        onBuildFacts(bundlerFacts, { isRebuild, clientOutputLocked }) {
          if (closing || abortController.signal.aborted) {
            return Promise.resolve("discarded" as const);
          }
          let discarded = false;
          const cycle = outputQueue.then(async () => {
            if (closing || abortController.signal.aborted) return;
            const pending = pageChange;
            const accepted =
              clientOutputLocked &&
              pending &&
              (await Promise.race([
                hasCompiledSpaPageChange(
                  path.resolve(options.cwd, snapshot.plan.output.clientDir),
                  bundlerFacts,
                  pending.change,
                ),
                pending.result,
              ]))
                ? pending
                : undefined;
            // Expiry or shutdown can win while the marker read is in flight.
            // Never link an abandoned build to the previous route table.
            if (replacingSpaSession || closing) {
              discarded = true;
              return;
            }
            accepted?.claim();
            const next = accepted?.revision ?? snapshot;
            const outputSnapshot = await createFrameworkOutputSnapshot(
              options.cwd,
              [next.plan],
            );
            let linkedOutput: Awaited<
              ReturnType<typeof linkAndEmitBuildOutput<TBundlerCfg>>
            >;
            let nextDocument: Buffer | undefined;
            const releaseApi = accepted
              ? apiGateway?.holdRequests()
              : undefined;
            const previousId = sessionId;
            if (accepted) sessionId = accepted.change.marker;
            try {
              linkedOutput = await linkAndEmitBuildOutput({
                bundlerFacts,
                graph: next.graph,
                plan: next.plan,
                config: next.config,
                cwd: options.cwd,
                hooks: outputHooks,
                pluginCtx: pluginContext,
                isRebuild,
                onHtmlEmitted: canRefreshSpaPages
                  ? (_fileName, html) => {
                      nextDocument = Buffer.from(html);
                    }
                  : undefined,
              });
              if (accepted && !closing) {
                const child = apiProcessController.process;
                if (child) {
                  await notifyApiPageRuntime(
                    child,
                    accepted.change.marker,
                    linkedOutput.frameworkRuntime,
                    abortController.signal,
                  );
                  if (child !== apiProcessController.process) {
                    throw new Error(
                      "The API process changed during the SPA page update.",
                    );
                  }
                  acceptedApiPage = {
                    process: child,
                    runtime: linkedOutput.frameworkRuntime,
                  };
                }
                snapshot = next;
              }
            } catch (error) {
              sessionId = previousId;
              if (accepted && !closing) apiGateway?.fail(error);
              if (accepted) {
                await outputSnapshot.restore();
                accepted.settle(false);
                discarded = true;
                return;
              }
              return rethrowAfterCleanup(
                error,
                () => outputSnapshot.restore(),
                "[evjs] Framework output cycle failed and canonical output rollback also failed.",
              );
            } finally {
              releaseApi?.();
            }
            if (replacingSpaSession) {
              // An independent build may still be emitting when the route
              // deadline expires. Keep the last committed document visible.
              sessionId = previousId;
              await outputSnapshot.restore();
              discarded = true;
              return;
            }
            outputSnapshot.commit();
            spaDocument = nextDocument;
            frameworkRuntime = linkedOutput.frameworkRuntime;
            serverEntry = linkedOutput.output.server.entry;
            const inventory = bundlerFacts.emittedFiles?.server;
            selfContainedApiEntry = !!(
              canRefreshSpaPages &&
              serverEntry &&
              !next.plan.resolve?.external &&
              !next.plan.server.externals &&
              inventory?.includes(serverEntry) &&
              inventory.every(
                (file) =>
                  file === serverEntry ||
                  file === "stats.json" ||
                  file.endsWith(".map"),
              )
            );
            if (accepted && !closing)
              listener?.refreshDocument(sessionId, abortController.signal);
            accepted?.settle(!closing);
            await runAfterBuildHooks(
              hooks,
              createBuildResult(linkedOutput.output, isRebuild, {
                frameworkRuntime: linkedOutput.frameworkRuntime,
              }),
              { cwd: options.cwd, emittedFiles: bundlerFacts.emittedFiles },
            );
          });
          outputQueue = cycle.then(
            () => undefined,
            () => {
              pageChange?.settle(false);
            },
          );
          return cycle.then(() =>
            discarded || closing || abortController.signal.aborted
              ? ("discarded" as const)
              : ("published" as const),
          );
        },
        onServerBundleUnavailable(diagnostic) {
          if (!closing) apiGateway?.fail(new Error(diagnostic));
        },
        async onServerBundleReady(format) {
          if (closing || abortController.signal.aborted) return;
          const state: DevApiRuntimeState<TBundlerCfg> = {
            config: snapshot.config,
            frameworkRuntime,
            plan: snapshot.plan,
            selfContainedApiEntry,
            serverEntry,
          };
          const cycle = apiQueue.then(() => restartApiServer(state, format));
          apiQueue = cycle.then(
            () => undefined,
            () => undefined,
          );
          await cycle;
        },
      },
    });

    logger.info`${formatDevServerReady(
      controller.origin,
      options.config,
      options.plan,
    )}`;

    return {
      async refreshSpaPages(revision, change, publish) {
        if (!canRefreshSpaPages) return false;
        let finish!: (accepted: boolean) => void;
        const result = new Promise<boolean>((resolve) => {
          finish = resolve;
        });
        const stage = outputQueue.then(async () => {
          if (closing || replacingSpaSession || pageChange) {
            finish(false);
            return;
          }
          await publish();
          if (closing) {
            finish(false);
            return;
          }
          const settle = (accepted: boolean) => {
            clearTimeout(timeout);
            replacingSpaSession = !accepted;
            pageChange = undefined;
            finish(accepted);
          };
          const timeout = setTimeout(
            () => settle(false),
            SPA_PAGE_COMPILE_TIMEOUT_MS,
          );
          pageChange = {
            revision,
            change,
            result,
            settle,
            claim: () => clearTimeout(timeout),
          };
        });
        outputQueue = stage.catch(() => {});
        await stage;
        return result;
      },
      get done() {
        const done = controller?.done ?? Promise.resolve();
        return apiGateway ? Promise.race([done, apiGateway.failure]) : done;
      },
      get origin() {
        return controller?.origin ?? "";
      },
      activate() {
        if (closing) return activationPromise ?? Promise.resolve();
        activationPromise ??= runDevServerReadyHooks(
          hooks,
          pluginContext,
          controller?.origin ?? "",
          abortController.signal,
        );
        return activationPromise;
      },
      close,
    };
  } catch (error) {
    return rethrowAfterCleanup(
      error,
      close,
      "[evjs] Dev session startup failed and cleanup also failed.",
    );
  }
}

function notifyApiPageRuntime(
  child: ApiProcess,
  id: string,
  runtime: ReturnType<typeof createFrameworkRuntime>,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timeout);
      child.off("message", message);
      child.off("exit", cancel);
      signal.removeEventListener("abort", cancel);
      if (error) reject(error);
      else resolve();
    };
    const message = (value: unknown) => {
      if (
        value &&
        typeof value === "object" &&
        "type" in value &&
        value.type === "evjs-page-runtime-ready" &&
        "id" in value &&
        value.id === id
      )
        finish();
    };
    const cancel = () =>
      finish(
        new Error("[evjs] API process closed during SPA route publication."),
      );
    const timeout = setTimeout(
      () =>
        finish(
          new Error(
            "[evjs] API process did not acknowledge the SPA route update.",
          ),
        ),
      2_000,
    );
    child.on("message", message);
    child.once("exit", cancel);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted || !child.connected || !child.send) cancel();
    else
      child.send({ type: "evjs-page-runtime", id, runtime }, (error) => {
        if (error) finish(error);
      });
  });
}

function formatDevServerReady(
  origin: string,
  config: Pick<ResolvedFrameworkConfig, "routing">,
  plan: Pick<BuildPlan, "html" | "server">,
): string {
  const pageUrls = formatDevPageUrls(origin, config, plan);
  const lines = ["App listening at:", ...formatDevServerAddresses(origin)];
  if (pageUrls) {
    lines.push(
      "  Pages:",
      ...pageUrls.map((page) => `    ${page.pageId}: ${page.url}`),
    );
  }
  return lines.join("\n");
}

function formatDevServerAddresses(origin: string): string[] {
  const addresses = [`  Local: ${origin}`];
  try {
    const networkUrl = new URL(origin);
    if (networkUrl.hostname !== "localhost") return addresses;
    const networkAddress = Object.values(os.networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .find((entry) => entry.family === "IPv4" && !entry.internal);
    if (!networkAddress) return addresses;
    networkUrl.hostname = networkAddress.address;
    addresses.push(`  Network: ${networkUrl.origin}`);
  } catch {
    // Custom adapters may intentionally provide a non-standard origin.
  }
  return addresses;
}

export function formatDevPageUrls(
  origin: string,
  config: Pick<ResolvedFrameworkConfig, "routing">,
  plan: Pick<BuildPlan, "html" | "server">,
): Array<{ pageId: string; url: string }> | undefined {
  if (config.routing?.mode !== "mpa") return undefined;

  const htmlPageIds = new Set<string>();
  const pageUrls = plan.html.flatMap((document) => {
    const pageId = document.owner.pageId;
    if (!pageId) return [];
    htmlPageIds.add(pageId);
    return [{ pageId, url: formatDevUrl(origin, `/${document.fileName}`) }];
  });
  for (const route of config.routing.routes) {
    if (route.kind === "layout" || htmlPageIds.has(route.id)) continue;
    const serverDocument = plan.server.documents?.find(
      (document) => document.pageId === route.id,
    );
    pageUrls.push({
      pageId: route.id,
      url: formatDevUrl(
        origin,
        serverDocument ? `/${serverDocument.fileName}` : route.path,
      ),
    });
  }
  return pageUrls.length > 0 ? pageUrls : undefined;
}

function formatDevUrl(origin: string, pathname: string): string {
  const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return `${origin}${encodeURI(normalized)}`;
}
