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

function failOwner(owner: EmbeddedOwner, cause: unknown): void {
  owner.cleanupError ??=
    cause instanceof Error ? cause : new Error(String(cause));
  owner.fail?.(owner.cleanupError);
}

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
