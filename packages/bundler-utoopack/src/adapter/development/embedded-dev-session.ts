import { createRequire } from "node:module";
import type { ConfigComplete, DevServerReadyContext } from "@utoo/pack";
import type {
  UtoopackClientBuildContext,
  UtoopackDevRuntime,
} from "../execution/utoopack.js";
import { markUtoopackProcessForDev } from "./dev-process-mode.js";
import {
  closeDevProjects,
  type DevProjects,
  openDevProjects,
} from "./dev-projects.js";
import { ensureUtoopackProcessWorkerScheduler } from "./dev-worker-scheduler.js";

export type DevBuildPublication =
  | { kind: "client"; context: UtoopackClientBuildContext }
  | { kind: "server"; diagnostic?: string }
  | { kind: "project"; changedTargets: ("client" | "server")[] };

export interface UtoopackDevWorkerOptions {
  cwd: string;
  config: ConfigComplete;
  /** The native writer waits until host publication and API readiness finish. */
  onBuild?(publication: DevBuildPublication): Promise<void>;
  onServerError?(error: Error): void;
  spaHistoryFallbackRuleIndex?: number;
  server: {
    port: number;
    https: boolean;
    hostname: string;
    logServerInfo: boolean;
  };
}

export interface UtoopackDevSessionReadyContext extends DevServerReadyContext {
  spaHistoryFallbackUpdated: boolean;
}

export interface UtoopackDevSessionHandle {
  ready: Promise<UtoopackDevSessionReadyContext>;
  /** Resolves when this Session closes and rejects on unexpected failure. */
  done: Promise<void>;
  /** Rejects on failure and remains pending after a successful Session close. */
  failure: Promise<never>;
  throwIfFailed(): void;
  close(): Promise<void>;
}

const DEV_SESSION_CLOSE_TIMEOUT_MS = 10_000;

class UtoopackSessionCloseTimeoutError extends Error {}

export function waitForSessionClose(
  done: Promise<void>,
  timeoutMs = DEV_SESSION_CLOSE_TIMEOUT_MS,
): Promise<void> {
  let timeout: NodeJS.Timeout | undefined;
  const timeoutError = new UtoopackSessionCloseTimeoutError(
    `[evjs] Timed out after ${timeoutMs}ms while waiting for the Utoopack native owner to release its Session resources. Restart ev dev to recover safely.`,
  );
  return Promise.race([
    done,
    new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(timeoutError), timeoutMs);
      timeout.unref();
    }),
  ]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}

const require = createRequire(import.meta.url);
const ownerKey = Symbol.for("@evjs/bundler-utoopack/embedded-owner");

interface EmbeddedOwner {
  binding: string;
  active: boolean;
  cleanupError?: Error;
  runtime?: Promise<UtoopackDevRuntime>;
  fail?: (error: unknown) => void;
}
const owners = globalThis as typeof globalThis & {
  [ownerKey]?: EmbeddedOwner;
};

function failOwner(owner: EmbeddedOwner, cause: unknown): void {
  owner.cleanupError ??=
    cause instanceof Error ? cause : new Error(String(cause));
  owner.fail?.(owner.cleanupError);
}

/** Detect support before loading the addon into the process N-API environment. */
export function supportsEmbeddedDev(): boolean {
  if (require("@utoo/pack/package.json").nativeDevSessionCloseVersion !== 1)
    return false;
  let capabilities: string;
  try {
    capabilities = require.resolve("@utoo/pack/dev-capabilities");
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ERR_PACKAGE_PATH_NOT_EXPORTED"
    )
      return false;
    throw error;
  }
  return require(capabilities).embeddedFatalErrorVersion === 1;
}

export function startEmbeddedDev(
  options: UtoopackDevWorkerOptions,
): UtoopackDevSessionHandle {
  markUtoopackProcessForDev();
  const binding = require.resolve("@utoo/pack/cjs/binding.js");
  let owner = owners[ownerKey];
  if (
    (owner && owner.binding !== binding) ||
    (!owner && require.cache[binding])
  ) {
    throw new Error(
      "[evjs] Another runtime owns the Utoopack native binding. Restart the current command.",
    );
  }
  if (owner?.cleanupError) throw owner.cleanupError;
  if (owner?.active)
    throw new Error(
      "[evjs] Another Utoopack dev Session is active in this process.",
    );
  owner ??= owners[ownerKey] = { binding, active: false };
  if (require(binding).getDevSessionCloseVersion?.() !== 1) {
    throw new Error(
      "[evjs] The installed Utoopack native binary does not match the package's embedded close capability.",
    );
  }
  const currentOwner = owner;
  owner.runtime ??= ensureUtoopackProcessWorkerScheduler().then((scheduler) => {
    void scheduler.failure.catch((cause) => failOwner(currentOwner, cause));
    return require("@utoo/pack") as UtoopackDevRuntime;
  });
  owner.active = true;
  return runEmbeddedDev(options, owner.runtime, owner);
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function runEmbeddedDev(
  options: UtoopackDevWorkerOptions,
  runtime: Promise<UtoopackDevRuntime>,
  owner: EmbeddedOwner,
): UtoopackDevSessionHandle {
  const session: DevProjects = { closing: false };
  const ready = deferred<UtoopackDevSessionReadyContext>();
  const done = deferred<void>();
  const failure = deferred<never>();
  void ready.promise.catch(() => {});
  void done.promise.catch(() => {});
  void failure.promise.catch(() => {});
  const cancelled = new Error(
    "[evjs] The embedded Utoopack Session closed before publication.",
  );
  const pending = new Set<(reason: Error) => void>();
  let failureReason: Error | undefined;
  let closePromise: Promise<void> | undefined;
  const fail = (cause: unknown) => {
    if (failureReason) return;
    failureReason = cause instanceof Error ? cause : new Error(String(cause));
    ready.reject(failureReason);
    done.reject(failureReason);
    failure.reject(failureReason);
  };
  const publish = async (publication: DevBuildPublication) => {
    if (session.closing) return;
    const cancellation = deferred<void>();
    pending.add(cancellation.reject);
    try {
      await Promise.race([
        options.onBuild?.(publication),
        cancellation.promise,
      ]);
    } catch (error) {
      if (error !== cancelled) fail(error);
      throw error;
    } finally {
      pending.delete(cancellation.reject);
    }
  };
  owner.fail = fail;
  const onFatalError = (error: unknown) => {
    if (error !== cancelled) failOwner(owner, error);
  };
  const opened = runtime
    .then(async (pack) => {
      if (session.closing) return;
      const context = await openDevProjects(pack, options, session, {
        publish,
        onFatalError,
        onServerFailure: onFatalError,
        onServerError: (error) =>
          options.onServerError?.(
            error instanceof Error ? error : new Error(String(error)),
          ),
      });
      if (context) ready.resolve(context);
    }, onFatalError)
    .catch((error) => {
      if (error instanceof AggregateError) failOwner(owner, error);
      else if (error !== cancelled) fail(error);
    });
  return {
    ready: ready.promise,
    done: done.promise,
    failure: failure.promise,
    throwIfFailed() {
      if (failureReason) throw failureReason;
    },
    close() {
      closePromise ??= (async () => {
        const failureBeforeClose = failureReason;
        session.closing = true;
        ready.reject(cancelled);
        for (const reject of pending) reject(cancelled);
        try {
          await waitForSessionClose(
            opened.then(() => closeDevProjects(session)),
          );
        } catch (error) {
          failOwner(owner, error);
          throw error;
        }
        owner.fail = undefined;
        owner.active = false;
        if (failureBeforeClose === undefined && failureReason)
          throw failureReason;
        done.resolve();
      })();
      return closePromise;
    },
  };
}
