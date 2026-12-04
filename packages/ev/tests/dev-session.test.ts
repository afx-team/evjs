import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withActiveBundler } from "../src/_internal/build/bundler/config.js";
import type {
  BundlerAdapter,
  BundlerDevContext,
  BundlerDevController,
} from "../src/_internal/build/bundler/contracts.js";
import { prepareDevRevision } from "../src/_internal/build/dev/revision.js";
import {
  formatDevPageUrls,
  startDevSession,
} from "../src/_internal/build/dev/session.js";
import * as spaPages from "../src/_internal/build/dev/spa-pages.js";
import { createCoreGraph } from "../src/_internal/build/graph/index.js";
import * as frameworkOutput from "../src/_internal/build/output/framework-output.js";
import { createBuildPlan } from "../src/_internal/build/plan/index.js";
import { resolveConfig } from "../src/config/index.js";
import type { Plugin } from "../src/plugin/index.js";

const capabilities = {
  build: { server: true, rsc: true, ppr: true },
} as const;

interface ControlledBundler {
  readonly adapter: BundlerAdapter<Record<string, never>>;
  readonly contexts: BundlerDevContext<Record<string, never>>[];
  readonly events: string[];
}

const temporaryProjects = new Set<string>();
let buildId = 0;

function createControlledBundler(
  origins: readonly string[] = [],
): ControlledBundler {
  const contexts: BundlerDevContext<Record<string, never>>[] = [];
  const events: string[] = [];
  const adapter: BundlerAdapter<Record<string, never>> = {
    name: "controlled-session",
    capabilities,
    async build() {
      return {};
    },
    async dev(context): Promise<BundlerDevController> {
      const index = contexts.length + 1;
      contexts.push(context);
      events.push(`start:${index}`);
      let closed = false;
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      return {
        origin:
          origins[index - 1] ?? `http://localhost:${context.config.dev.port}`,
        done,
        async close() {
          if (closed) return;
          closed = true;
          events.push(`close:${index}`);
          resolveDone();
        },
      };
    },
  };
  return { adapter, contexts, events };
}

async function createProject(): Promise<string> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "evjs-session-"));
  temporaryProjects.add(cwd);
  await fs.writeFile(
    path.join(cwd, "package.json"),
    `${JSON.stringify({ name: "dev-session-test", private: true })}\n`,
  );
  return cwd;
}

async function createSessionInput(
  cwd: string,
  bundler: BundlerAdapter<Record<string, never>>,
  plugins: Plugin<Record<string, never>>[] = [],
) {
  const config = withActiveBundler(
    resolveConfig<Record<string, never>>({
      conventions: false,
      plugins,
    }),
    bundler,
  );
  const analysis = await createCoreGraph(config, cwd);
  const plan = createBuildPlan(config, analysis.graph, {
    buildId: `dev-session-${++buildId}`,
    mode: "development",
  });
  return { config, graph: analysis.graph, plan };
}

async function start(
  cwd: string,
  controlled: ControlledBundler,
  plugins: Plugin<Record<string, never>>[] = [],
) {
  const input = await createSessionInput(cwd, controlled.adapter, plugins);
  return startDevSession({
    ...input,
    bundler: controlled.adapter,
    cwd,
    registerExitCleanup() {
      return () => {};
    },
    registerWatchFile() {},
  });
}

afterEach(async () => {
  await Promise.all(
    [...temporaryProjects].map((cwd) =>
      fs.rm(cwd, { recursive: true, force: true }),
    ),
  );
  temporaryProjects.clear();
});

describe("immutable dev session", () => {
  it.each([
    "marker verification",
    "server output publication",
  ])("discards a SPA build if %s outlives the compile deadline", async (blocked) => {
    const cwd = await createProject();
    await fs.mkdir(path.join(cwd, "src/pages"), { recursive: true });
    await fs.writeFile(
      path.join(cwd, "src/pages/page.tsx"),
      "export default () => null;",
    );
    await fs.writeFile(path.join(cwd, "index.html"), '<div id="app"></div>');
    const controlled = createControlledBundler();
    const bundler = {
      ...controlled.adapter,
      capabilities: {
        ...capabilities,
        dev: { clientMiddleware: false, spaPageChanges: true },
      },
    };
    const revision = await prepareDevRevision({
      cwd,
      bundler,
      buildId: "spa-timeout",
      reloadConfig: false,
      userConfig: { routing: { mode: "spa" } },
      dependencies: { add() {}, setRouteRoots() {} },
      resolveRuntimeConfig: async (config) => config,
    });
    const session = await startDevSession({
      ...revision,
      cwd,
      registerExitCleanup: () => () => {},
      registerWatchFile() {},
    });
    const context = controlled.contexts[0];
    const facts = (file: string) => ({
      clientEntryAssets: { main: { js: [file], css: [] } },
    });
    const entered = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const wait = async () => {
      entered.resolve();
      await unblock.promise;
    };
    try {
      await context.callbacks.onBuildFacts(facts("old.js"), {
        isRebuild: false,
      });
      const before = context.getSpaDocument?.()?.toString();
      expect(before).toContain("old.js");
      const verifyMarker = blocked === "marker verification";
      if (verifyMarker) {
        vi.spyOn(spaPages, "hasCompiledSpaPageChange").mockImplementationOnce(
          async () => {
            await wait();
            return true;
          },
        );
      } else {
        const emit = frameworkOutput.linkAndEmitBuildOutput;
        vi.spyOn(
          frameworkOutput,
          "linkAndEmitBuildOutput",
        ).mockImplementationOnce(async (options) => {
          const output = await emit(options);
          await wait();
          return output;
        });
      }
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const refresh = session.refreshSpaPages(
        revision,
        {
          marker: "next",
          entryName: "main",
          generatedIR: revision.generatedIR,
        },
        async () => {},
      );
      const build = context.callbacks.onBuildFacts(facts("new.js"), {
        isRebuild: true,
        clientOutputLocked: verifyMarker,
      });
      await entered.promise;
      const finished = vi.fn();
      void refresh.then(finished);
      await vi.advanceTimersByTimeAsync(2_001);
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(7_999);
      await expect(refresh).resolves.toBe(false);
      if (!verifyMarker) unblock.resolve();
      await expect(build).resolves.toBe("discarded");
      unblock.resolve();
      await expect(
        context.callbacks.onBuildFacts(facts("late.js"), { isRebuild: true }),
      ).resolves.toBe("discarded");
      expect(context.getSpaDocument?.()?.toString()).toBe(before);
      expect(
        await fs.readFile(
          path.join(cwd, revision.plan.output.clientDir, "index.html"),
          "utf8",
        ),
      ).toBe(before);
    } finally {
      unblock.resolve();
      vi.useRealTimers();
      vi.restoreAllMocks();
      await session.close();
    }
  });

  it("formats server-rendered MPA Pages with their Document URLs", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler();
    const input = await createSessionInput(cwd, controlled.adapter);
    input.config.routing = {
      mode: "mpa",
      html: "./index.html",
      mount: "#app",
      routes: [
        {
          id: "report",
          path: "/report",
          module: "./src/pages/report/page.tsx",
        },
      ],
    };
    input.plan.server.documents = [
      {
        pageId: "report",
        documentId: "report",
        applicationId: "default",
        template: "./index.html",
        fileName: "report.html",
        mount: "#app",
      },
    ];

    expect(
      formatDevPageUrls("http://localhost:3000", input.config, input.plan),
    ).toEqual([{ pageId: "report", url: "http://localhost:3000/report.html" }]);
  });

  it("discards old build facts that arrive after a replacement session starts", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler();
    const oldSession = await start(cwd, controlled);
    await oldSession.close();
    const newSession = await start(cwd, controlled);

    await expect(
      controlled.contexts[0]?.callbacks.onBuildFacts({}, { isRebuild: true }),
    ).resolves.toBe("discarded");
    await expect(
      controlled.contexts[1]?.callbacks.onBuildFacts({}, { isRebuild: false }),
    ).resolves.toBe("published");
    expect(controlled.contexts[1]?.signal.aborted).toBe(false);
    expect(controlled.events).toEqual(["start:1", "close:1", "start:2"]);

    await newSession.close();
  });

  it("runs plugin setup and dispose exactly once for each session", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler();
    const events: string[] = [];
    const plugin: Plugin<Record<string, never>> = {
      id: "session-lifecycle",
      setup() {
        events.push("setup");
        return {
          dispose() {
            events.push("dispose");
          },
        };
      },
    };

    const first = await start(cwd, controlled, [plugin]);
    await first.close();
    const second = await start(cwd, controlled, [plugin]);
    await second.close();

    expect(events).toEqual(["setup", "dispose", "setup", "dispose"]);
  });

  it("reports the actual client origin once for each immutable session", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler([
      "dev-server-one",
      "https://localhost:4312",
    ]);
    const events: string[] = [];
    const plugin: Plugin<Record<string, never>> = {
      id: "dev-server-ready",
      setup() {
        events.push("setup");
        return {
          devServerReady(ctx) {
            events.push(`ready:${ctx.origin}`);
          },
          dispose() {
            events.push("dispose");
          },
        };
      },
    };

    const first = await start(cwd, controlled, [plugin]);
    await first.activate();
    await expect(
      controlled.contexts[0]?.callbacks.onBuildFacts({}, { isRebuild: false }),
    ).resolves.toBe("published");
    await expect(
      controlled.contexts[0]?.callbacks.onBuildFacts({}, { isRebuild: true }),
    ).resolves.toBe("published");
    await first.close();

    const second = await start(cwd, controlled, [plugin]);
    await second.activate();
    await second.close();

    expect(events).toEqual([
      "setup",
      "ready:dev-server-one",
      "dispose",
      "setup",
      "ready:https://localhost:4312",
      "dispose",
    ]);
  });

  it("does not order devServerReady before the initial output hooks", async () => {
    const cwd = await createProject();
    const base = createControlledBundler(["http://localhost:4314"]);
    const events: string[] = [];
    let initialFactsPublished!: Promise<"discarded" | "published">;
    const controlled: ControlledBundler = {
      ...base,
      adapter: {
        ...base.adapter,
        dev(context) {
          initialFactsPublished = context.callbacks.onBuildFacts(
            {},
            { isRebuild: false },
          );
          return base.adapter.dev(context);
        },
      },
    };
    const plugin: Plugin<Record<string, never>> = {
      id: "ready-build-order",
      setup() {
        return {
          beforeBuild() {
            events.push("beforeBuild");
          },
          afterBuild() {
            events.push("afterBuild");
          },
          devServerReady() {
            events.push("devServerReady");
          },
        };
      },
    };

    const session = await start(cwd, controlled, [plugin]);
    await expect(initialFactsPublished).resolves.toBe("published");
    expect(events).toEqual(["beforeBuild", "afterBuild"]);
    await session.activate();
    await session.close();

    expect(events).toEqual(["beforeBuild", "afterBuild", "devServerReady"]);
  });

  it("aborts and waits for an active devServerReady hook before disposal", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler(["http://localhost:4315"]);
    const events: string[] = [];
    let readySignal: AbortSignal | undefined;
    let settleReady!: () => void;
    const readySettled = new Promise<void>((resolve) => {
      settleReady = resolve;
    });
    const plugin: Plugin<Record<string, never>> = {
      id: "pending-dev-server-ready",
      setup() {
        return {
          async devServerReady({ signal }) {
            readySignal = signal;
            events.push("ready");
            await readySettled;
            events.push("ready:settled");
          },
          dispose() {
            events.push("dispose");
          },
        };
      },
    };

    const session = await start(cwd, controlled, [plugin]);
    const activation = session.activate();
    expect(events).toEqual(["ready"]);

    let closeSettled = false;
    const closing = session.close().then(() => {
      closeSettled = true;
    });
    await Promise.resolve();

    expect(readySignal?.aborted).toBe(true);
    expect(closeSettled).toBe(false);
    expect(events).toEqual(["ready"]);

    settleReady();
    await activation;
    await closing;

    expect(controlled.events).toEqual(["start:1", "close:1"]);
    expect(events).toEqual(["ready", "ready:settled", "dispose"]);
  });

  it("closes the controller and disposes plugins when devServerReady fails", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler(["http://localhost:4313"]);
    const events: string[] = [];
    const plugin: Plugin<Record<string, never>> = {
      id: "failing-dev-server-ready",
      setup() {
        return {
          devServerReady() {
            events.push("ready");
            throw new Error("ready failed");
          },
          dispose() {
            events.push("dispose");
          },
        };
      },
    };

    const session = await start(cwd, controlled, [plugin]);
    await expect(session.activate()).rejects.toThrow("ready failed");
    await session.close();

    expect(controlled.events).toEqual(["start:1", "close:1"]);
    expect(events).toEqual(["ready", "dispose"]);
  });
});
