import { beforeEach, expect, it, vi } from "vitest";
import {
  closeDevProjects,
  openDevProjects,
} from "../src/adapter/development/dev-projects.js";
import type { UtoopackDevWorkerOptions } from "../src/adapter/development/dev-worker-protocol.js";
import { runEmbeddedDev } from "../src/adapter/development/embedded-dev-session.js";

vi.mock("../src/adapter/development/dev-projects.js", () => ({
  openDevProjects: vi.fn(),
  closeDevProjects: vi.fn(),
}));

const runtime = Promise.resolve({ serve: vi.fn() });
const server = {
  port: 0,
  https: false,
  hostname: "localhost",
  logServerInfo: false,
};
const options: UtoopackDevWorkerOptions = {
  cwd: ".",
  config: { entry: [] },
  server,
};

beforeEach(() => vi.resetAllMocks());

it("propagates fatal events and closes the same native owner once", async () => {
  const cause = new Error("native watcher stopped");
  vi.mocked(openDevProjects).mockImplementation(
    async (_runtime, _options, _session, events) => {
      events.onFatalError?.(cause);
    },
  );
  const owner = { binding: "test", active: true, cleanupError: undefined };
  const session = runEmbeddedDev(options, runtime, owner);
  await expect(session.ready).rejects.toBe(cause);
  await expect(session.done).rejects.toBe(cause);
  await expect(session.failure).rejects.toBe(cause);
  expect(() => session.throwIfFailed()).toThrow(cause);
  await Promise.all([session.close(), session.close()]);
  expect(closeDevProjects).toHaveBeenCalledTimes(1);
  expect(owner.active).toBe(false);
  expect(owner.cleanupError).toBe(cause);
});

it("retains a runtime initialization failure after close", async () => {
  const cause = new Error("loader scheduler initialization failed");
  const owner = { binding: "test", active: true, cleanupError: undefined };
  const session = runEmbeddedDev(options, Promise.reject(cause), owner);
  await expect(session.ready).rejects.toBe(cause);
  await session.close();
  expect(owner.cleanupError).toBe(cause);
  expect(openDevProjects).not.toHaveBeenCalled();
});

it("rejects close on a new fatal server failure during shutdown", async () => {
  const cause = new Error("server watcher failed during shutdown");
  vi.mocked(openDevProjects).mockImplementation(
    async (_runtime, _options, _session, events) => {
      vi.mocked(closeDevProjects).mockImplementation(async () => {
        events.onServerFailure(cause);
      });
      return { ...server, clientPaths: [], spaHistoryFallbackUpdated: false };
    },
  );
  const owner = { binding: "test", active: true, cleanupError: undefined };
  const session = runEmbeddedDev(options, runtime, owner);
  await session.ready;
  const close = session.close();
  expect(session.close()).toBe(close);
  await expect(close).rejects.toBe(cause);
  await expect(session.done).rejects.toBe(cause);
  expect(owner.cleanupError).toBe(cause);
});

it("releases a writer waiting for publication when startup is cancelled", async () => {
  let start!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const released = vi.fn();
  vi.mocked(openDevProjects).mockImplementation(
    async (_runtime, _options, _session, events) => {
      try {
        await events.publish({ kind: "server" });
      } catch (error) {
        events.onServerFailure(error);
        throw error;
      } finally {
        released();
      }
    },
  );
  const owner = { binding: "test", active: true, cleanupError: undefined };
  const session = runEmbeddedDev(
    {
      ...options,
      onBuild() {
        start();
        return new Promise(() => {});
      },
    },
    runtime,
    owner,
  );
  await started;
  expect(released).not.toHaveBeenCalled();
  await session.close();
  expect(released).toHaveBeenCalledOnce();
  expect(owner.active).toBe(false);
  expect(owner.cleanupError).toBeUndefined();
  await expect(session.ready).rejects.toThrow("closed before publication");
  await expect(session.done).resolves.toBeUndefined();
  expect(() => session.throwIfFailed()).not.toThrow();
});

it("retains a native cleanup failure on the owner", async () => {
  const cause = new AggregateError(
    [new Error("shutdown failed")],
    "cleanup failed",
  );
  vi.mocked(openDevProjects).mockRejectedValue(cause);
  const owner = { binding: "test", active: true, cleanupError: undefined };
  const session = runEmbeddedDev(options, runtime, owner);
  await expect(session.ready).rejects.toBe(cause);
  await session.close();
  expect(owner.cleanupError).toBe(cause);
});

it("prevents owner reuse if native shutdown stalls", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(closeDevProjects).mockReturnValue(new Promise(() => {}));
    const owner = { binding: "test", active: true, cleanupError: undefined };
    const session = runEmbeddedDev(options, runtime, owner);
    const close = expect(session.close()).rejects.toThrow("Timed out");
    await vi.advanceTimersByTimeAsync(10_001);
    await close;
    expect(owner.cleanupError).toBeInstanceOf(Error);
    expect(owner.active).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
