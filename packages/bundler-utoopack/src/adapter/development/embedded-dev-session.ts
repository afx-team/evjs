import { createRequire } from "node:module";
import type { UtoopackDevRuntime } from "../execution/utoopack.js";
import { markUtoopackProcessForDev } from "./dev-process-mode.js";
import {
  closeDevProjects,
  type DevProjects,
  openDevProjects,
} from "./dev-projects.js";
import {
  type UtoopackDevSessionHandle,
  type UtoopackDevSessionReadyContext,
  waitForSessionClose,
} from "./dev-worker-client.js";
import type {
  DevBuildPublication,
  UtoopackDevWorkerOptions,
} from "./dev-worker-protocol.js";
import { ensureUtoopackProcessWorkerScheduler } from "./dev-worker-scheduler.js";

const require = createRequire(import.meta.url);
const ownerKey = Symbol.for("@evjs/bundler-utoopack/embedded-owner");
const workerKey = Symbol.for("@evjs/bundler-utoopack/process-native-owner");
interface EmbeddedOwner {
  binding: string;
  active: boolean;
  cleanupError?: Error;
  runtime?: Promise<UtoopackDevRuntime>;
  fail?: (error: unknown) => void;
}
const owners = globalThis as typeof globalThis & {
  [ownerKey]?: EmbeddedOwner;
  [workerKey]?: unknown;
};

/** Detect support before loading the addon into either N-API environment. */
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
    owners[workerKey] ||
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
    void scheduler.failure.catch((cause) => {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      currentOwner.cleanupError = error;
      currentOwner.fail?.(error);
    });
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
  const opened = runtime
    .then((pack) =>
      session.closing
        ? undefined
        : openDevProjects(pack, options, session, {
            publish,
            onFatalError: fail,
            onServerFailure: fail,
            onServerError: (error) =>
              options.onServerError?.(
                error instanceof Error ? error : new Error(String(error)),
              ),
          }),
    )
    .then(
      (context) => {
        if (context) ready.resolve(context);
      },
      (error) => {
        if (error instanceof AggregateError) owner.cleanupError = error;
        if (error !== cancelled) fail(error);
      },
    );
  return {
    ready: ready.promise,
    done: done.promise,
    failure: failure.promise,
    throwIfFailed() {
      if (failureReason) throw failureReason;
    },
    close() {
      closePromise ??= (async () => {
        session.closing = true;
        ready.reject(cancelled);
        for (const reject of pending) reject(cancelled);
        try {
          await waitForSessionClose(
            opened.then(() => closeDevProjects(session)),
          );
          owner.fail = undefined;
          owner.active = false;
          done.resolve();
        } catch (error) {
          owner.cleanupError =
            error instanceof Error ? error : new Error(String(error));
          fail(owner.cleanupError);
          throw error;
        }
      })();
      return closePromise;
    },
  };
}
