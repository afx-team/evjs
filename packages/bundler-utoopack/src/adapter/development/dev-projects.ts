import type { DevServerReadyContext } from "@utoo/pack";
import { assertUtoopackModuleReferenceSupport } from "../config/module-references.js";
import {
  runUtoopackDevServer,
  tryRunUtoopackMixedProject,
  type UtoopackDevRuntime,
} from "../execution/utoopack.js";
import type {
  DevBuildPublication,
  UtoopackDevWorkerOptions,
} from "./dev-worker-protocol.js";
import { rejections } from "./rejections.js";
import {
  createUtoopackClientDevConfig,
  startUtoopackServerProject,
} from "./server-project.js";

export interface DevProjects {
  client?: Awaited<ReturnType<typeof runUtoopackDevServer>>;
  serverProject?: Awaited<ReturnType<typeof startUtoopackServerProject>>;
  closing: boolean;
}

export async function openDevProjects(
  runtime: UtoopackDevRuntime,
  options: UtoopackDevWorkerOptions,
  session: DevProjects,
  events: {
    publish(publication: DevBuildPublication): Promise<void>;
    onServerError(error: unknown): void;
    onServerFailure(error: unknown): void;
    onFatalError?(error: Error): void;
  },
) {
  assertUtoopackModuleReferenceSupport(runtime, options.config);
  let readyContext: DevServerReadyContext | undefined;
  let spaHistoryFallbackUpdated = false;
  let clientBuildReceived = false;
  const serverOptions = {
    ...options.server,
    onFatalError: events.onFatalError,
    onReady(context: DevServerReadyContext) {
      if (context.clientPaths.length && !clientBuildReceived) {
        throw new Error(
          "[evjs] Utoopack reported readiness before publishing its initial build.",
        );
      }
      spaHistoryFallbackUpdated = updateSpaHistoryFallback(options, context);
      readyContext = context;
    },
  };
  session.client = await tryRunUtoopackMixedProject(
    runtime,
    options.config,
    options.cwd,
    serverOptions,
    ({ changedTargets }) => {
      clientBuildReceived = true;
      return events.publish({ kind: "project", changedTargets });
    },
  );
  if (!session.client && !session.closing) {
    if (options.config.server) {
      session.serverProject = await startUtoopackServerProject({
        cwd: options.cwd,
        config: options.config,
        onBuild: (diagnostic) => events.publish({ kind: "server", diagnostic }),
        onError(error) {
          if (!session.closing) events.onServerError(error);
        },
      });
      void session.serverProject.failure.catch((error: unknown) => {
        if (!session.closing) events.onServerFailure(error);
      });
    }
    session.client = await runUtoopackDevServer(
      runtime,
      createUtoopackClientDevConfig(options.config, options.cwd),
      options.cwd,
      {
        ...serverOptions,
        onClientBuild(context) {
          clientBuildReceived = true;
          return events.publish({ kind: "client", context });
        },
      },
    );
    // The isolated client can bind before the server watcher publishes the
    // canonical HTML. Advertise readiness only after both outputs are usable.
    if (!session.closing) await session.serverProject?.ready;
  }
  if (session.closing) return;

  if (!readyContext) {
    throw new Error(
      "[evjs] Utoopack Session completed serve() without reporting readiness.",
    );
  }

  return { ...readyContext, spaHistoryFallbackUpdated };
}

function updateSpaHistoryFallback(
  options: UtoopackDevWorkerOptions,
  context: DevServerReadyContext,
): boolean {
  const ruleIndex = options.spaHistoryFallbackRuleIndex;
  if (ruleIndex === undefined) return false;
  const rule = options.config.devServer?.proxy?.[ruleIndex];
  if (!rule) return false;
  const protocol = options.server.https ? "https" : "http";
  const hostname =
    context.hostname === "0.0.0.0" ? "localhost" : context.hostname;
  rule.target = `${protocol}://${hostname}:${context.port}`;
  return true;
}

export async function closeDevProjects(session: DevProjects): Promise<void> {
  const errors = await rejections([
    session.serverProject?.close(),
    session.client?.close(),
  ]);
  if (errors.length)
    throw new AggregateError(
      errors,
      "[evjs] Failed to close Utoopack Session.",
    );
}
