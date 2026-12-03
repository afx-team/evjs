import { createRequire } from "node:module";
import { parentPort } from "node:worker_threads";
import type { DevServerReadyContext } from "@utoo/pack";
import { assertUtoopackModuleReferenceSupport } from "../config/module-references.js";
import {
  runUtoopackDevServer,
  tryRunUtoopackMixedProject,
} from "../execution/utoopack.js";
import {
  type DevBuildPublication,
  PATH_REWRITE_BUFFER_BYTES,
  PATH_REWRITE_HEADER_INTS,
  PATH_REWRITE_TIMEOUT_MS,
  type UtoopackDevWorkerCommand,
  type UtoopackDevWorkerMessage,
  type UtoopackDevWorkerSessionOptions,
} from "./dev-worker-protocol.js";
import {
  ensureUtoopackProcessWorkerScheduler,
  type UtoopackProcessWorkerScheduler,
} from "./dev-worker-scheduler.js";
import { rejections } from "./rejections.js";
import {
  createUtoopackClientDevConfig,
  startUtoopackServerProject,
} from "./server-project.js";

interface ActiveSession {
  id: number;
  client?: Awaited<ReturnType<typeof runUtoopackDevServer>>;
  options: UtoopackDevWorkerSessionOptions;
  serverProject?: Awaited<ReturnType<typeof startUtoopackServerProject>>;
  closing: boolean;
  nextBuildId: number;
  publications: Map<number, { resolve(): void; reject(error: Error): void }>;
}

type UtoopackDevRuntime = Pick<typeof import("@utoo/pack"), "serve"> & {
  moduleReferencesVersion?: number;
  devServerBuildPublicationVersion?: number;
};

const require = createRequire(import.meta.url);
const port = requireParentPort();

let activeSession: ActiveSession | undefined;
let ownerExiting = false;
let runtime: UtoopackDevRuntime | undefined;
let commandQueue: Promise<void> = Promise.resolve();
const publicationCancelled = new Error(
  "[evjs] Utoopack Session closed during build publication.",
);

void initializeOwner().catch((error: unknown) => failOwner(error));

async function initializeOwner(): Promise<void> {
  const scheduler = await ensureUtoopackProcessWorkerScheduler();
  observeSchedulerFailure(scheduler);

  // Loading the public runtime only after scheduler registration ensures that
  // ProjectImpl observes the owner-realm registration as already delegated.
  runtime = require("@utoo/pack") as UtoopackDevRuntime;
  port.on("message", enqueueCommand);
  postMessage({ type: "owner-ready" });
}

function observeSchedulerFailure(
  scheduler: UtoopackProcessWorkerScheduler,
): void {
  void scheduler.failure.catch((error: unknown) => failOwner(error));
}

function enqueueCommand(command: UtoopackDevWorkerCommand): void {
  // Publication acknowledgements must bypass start/close, which can themselves
  // be waiting for the current publication to finish.
  if (command.type === "published") {
    const session = activeSession;
    const publication =
      session?.id === command.sessionId
        ? session.publications.get(command.buildId)
        : undefined;
    if (publication) {
      if (command.error) publication.reject(new Error(command.error));
      else publication.resolve();
    }
    return;
  }
  if (command.type === "close" && activeSession?.id === command.sessionId) {
    activeSession.closing = true;
    for (const publication of activeSession.publications.values()) {
      publication.reject(publicationCancelled);
    }
  }
  commandQueue = commandQueue
    .then(() => executeCommand(command))
    .catch((error: unknown) => failOwner(error, command.sessionId));
}

async function executeCommand(
  command: Exclude<UtoopackDevWorkerCommand, { type: "published" }>,
): Promise<void> {
  if (ownerExiting) return;
  if (command.type === "start") {
    await startSession(command.sessionId, command.options);
    return;
  }
  await closeSession(command.sessionId);
}

async function startSession(
  sessionId: number,
  options: UtoopackDevWorkerSessionOptions,
): Promise<void> {
  if (activeSession) {
    throw new Error(
      `[evjs] Cannot start Utoopack Session ${sessionId} while Session ${activeSession.id} still owns the native Project.`,
    );
  }
  if (!runtime) {
    throw new Error(
      "[evjs] Utoopack native owner started before initialization.",
    );
  }

  assertUtoopackModuleReferenceSupport(runtime, options.config);
  const session: ActiveSession = {
    id: sessionId,
    options,
    closing: false,
    nextBuildId: 0,
    publications: new Map(),
  };
  activeSession = session;
  installPathRewriteBridges(sessionId, options);

  let readyContext: DevServerReadyContext | undefined;
  let spaHistoryFallbackUpdated = false;
  let clientBuildReceived = false;
  const serverOptions = {
    ...options.server,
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
  try {
    session.client = await tryRunUtoopackMixedProject(
      runtime,
      options.config,
      options.cwd,
      serverOptions,
      ({ changedTargets }) => {
        clientBuildReceived = true;
        return publishBuild(session, { kind: "project", changedTargets });
      },
    );
    if (!session.client && !session.closing) {
      if (options.config.server) {
        session.serverProject = await startUtoopackServerProject({
          cwd: options.cwd,
          config: options.config,
          onBuild: (diagnostic) =>
            publishBuild(session, { kind: "server", diagnostic }),
          onError(error) {
            if (!session.closing)
              postMessage({
                type: "server-error",
                sessionId,
                message: error instanceof Error ? error.message : String(error),
              });
          },
        });
        void session.serverProject.failure.catch((error: unknown) => {
          if (!session.closing) failOwner(error, sessionId);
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
            return publishBuild(session, { kind: "client", context });
          },
        },
      );
      // The isolated client can bind before the server watcher publishes the
      // canonical HTML. Advertise readiness only after both outputs are usable.
      if (!session.closing) await session.serverProject?.ready;
    }
  } catch (error) {
    // serve() closes its own resources when initial publication rejects before
    // returning a handle. Propagate any independent startup or cleanup failure.
    if (error !== publicationCancelled) throw error;
  }
  if (session.closing) return;

  if (!readyContext) {
    throw new Error(
      `[evjs] Utoopack Session ${sessionId} completed serve() without reporting readiness.`,
    );
  }
  postMessage({
    type: "ready",
    sessionId,
    context: readyContext,
    spaHistoryFallbackUpdated,
  });
}

async function closeSession(sessionId: number): Promise<void> {
  const session = activeSession;
  if (!session || session.id !== sessionId) {
    throw new Error(
      `[evjs] Cannot close inactive Utoopack Session ${sessionId}${session ? ` while Session ${session.id} is active` : ""}.`,
    );
  }

  const errors = await rejections([
    session.serverProject?.close(),
    session.client?.close(),
  ]);
  if (errors.length) {
    throw new AggregateError(
      errors,
      "[evjs] Failed to close Utoopack Session.",
    );
  }
  activeSession = undefined;
  postMessage({ type: "closed", sessionId });
}

function publishBuild(
  session: ActiveSession,
  publication: DevBuildPublication,
): Promise<void> {
  if (session.closing || activeSession !== session) return Promise.resolve();
  const buildId = ++session.nextBuildId;
  return new Promise<void>((resolve, reject) => {
    session.publications.set(buildId, { resolve, reject });
    postMessage({ type: "build", sessionId: session.id, buildId, publication });
  }).finally(() => {
    session.publications.delete(buildId);
  });
}

function updateSpaHistoryFallback(
  options: UtoopackDevWorkerSessionOptions,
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

function installPathRewriteBridges(
  sessionId: number,
  options: UtoopackDevWorkerSessionOptions,
): void {
  for (const ruleIndex of options.pathRewriteFunctionIndexes) {
    const rule = options.config.devServer?.proxy?.[ruleIndex];
    if (!rule) {
      throw new Error(
        `[evjs] Utoopack proxy pathRewrite rule ${ruleIndex} is missing in Session ${sessionId}.`,
      );
    }
    rule.pathRewrite = (requestPath) =>
      invokeHostPathRewrite(sessionId, ruleIndex, requestPath);
  }
}

function invokeHostPathRewrite(
  sessionId: number,
  ruleIndex: number,
  requestPath: string,
): string {
  const shared = new SharedArrayBuffer(
    PATH_REWRITE_HEADER_INTS * Int32Array.BYTES_PER_ELEMENT +
      PATH_REWRITE_BUFFER_BYTES,
  );
  const header = new Int32Array(shared, 0, PATH_REWRITE_HEADER_INTS);
  postMessage({
    type: "path-rewrite",
    sessionId,
    ruleIndex,
    path: requestPath,
    shared,
  });
  const waitResult = Atomics.wait(header, 0, 0, PATH_REWRITE_TIMEOUT_MS);
  if (waitResult === "timed-out") {
    throw new Error(
      `[evjs] dev.proxy[${ruleIndex}].pathRewrite did not complete within ${PATH_REWRITE_TIMEOUT_MS}ms.`,
    );
  }
  const status = Atomics.load(header, 1);
  const length = Atomics.load(header, 2);
  const value = new TextDecoder().decode(
    new Uint8Array(
      shared,
      PATH_REWRITE_HEADER_INTS * Int32Array.BYTES_PER_ELEMENT,
      length,
    ),
  );
  if (status !== 1) throw new Error(value);
  return value;
}

function failOwner(cause: unknown, sessionId?: number): void {
  if (ownerExiting) return;
  ownerExiting = true;
  const error = cause instanceof Error ? cause : new Error(String(cause));
  if (sessionId === undefined) {
    postMessage({
      type: "owner-error",
      message: error.message,
      stack: error.stack,
    });
  } else {
    postMessage({
      type: "session-error",
      sessionId,
      message: error.message,
      stack: error.stack,
    });
  }
  setImmediate(() => process.exit(1));
}

function postMessage(message: UtoopackDevWorkerMessage): void {
  port.postMessage(message);
}

function requireParentPort(): NonNullable<typeof parentPort> {
  if (!parentPort) {
    throw new Error("[evjs] Utoopack native owner requires a parent port.");
  }
  return parentPort;
}
