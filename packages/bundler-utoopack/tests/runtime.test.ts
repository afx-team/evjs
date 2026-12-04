import type { ConfigComplete, DevServerBuildContext } from "@utoo/pack";
import { describe, expect, it, vi } from "vitest";
import type { UtoopackModuleReferenceConfig } from "../src/adapter/config/module-references.js";
import { runEmbeddedDev } from "../src/adapter/development/embedded-dev-session.js";
import * as serverProject from "../src/adapter/development/server-project.js";
import {
  runUtoopackBuild,
  runUtoopackDevServer,
  tryRunUtoopackMixedProject,
} from "../src/adapter/execution/utoopack.js";

const PROJECT_PATH = "/workspace/apps/example";
const config = {} as ConfigComplete;
const mixedConfig: ConfigComplete = {
  entry: [],
  server: { entry: "./server.ts" },
};

describe("Utoopack runtime invocation", () => {
  const referenceConfig: UtoopackModuleReferenceConfig = {
    entry: [],
    module: {
      references: [
        {
          resource: "/workspace/greeting.ts",
          references: [
            {
              id: "greeting",
              factory: {
                module: "/workspace/runtime.ts",
                export: "createReference",
              },
              data: null,
            },
          ],
          exports: [{ name: "Greeting", reference: "greeting" }],
        },
      ],
    },
  };

  it("rejects an unsupported runtime before it can build original source", () => {
    const build = vi.fn(async () => {});
    const serve = vi.fn(async () => ({ close: vi.fn() }));
    expect(() =>
      runUtoopackBuild({ build }, referenceConfig, PROJECT_PATH),
    ).toThrow("moduleReferencesVersion=1");
    expect(() =>
      runUtoopackDevServer({ serve }, referenceConfig, PROJECT_PATH, {
        port: 3000,
      }),
    ).toThrow("moduleReferencesVersion=1");
    expect(build).not.toHaveBeenCalled();
    expect(serve).not.toHaveBeenCalled();
  });

  it("forwards references only to a compatible runtime", async () => {
    const build = vi.fn(async () => {});
    await runUtoopackBuild(
      { build, moduleReferencesVersion: 1 },
      referenceConfig,
      PROJECT_PATH,
    );
    expect(build).toHaveBeenCalledWith(
      { config: referenceConfig },
      PROJECT_PATH,
    );
  });

  it("anchors builds to the project and lets Utoopack discover the workspace root", async () => {
    const build = vi.fn(
      async (..._args: Parameters<typeof import("@utoo/pack")["build"]>) => {},
    );

    await runUtoopackBuild({ build }, config, PROJECT_PATH);

    expect(build).toHaveBeenCalledWith({ config }, PROJECT_PATH);
  });

  it("anchors dev to the project and lets Utoopack discover the workspace root", async () => {
    const handle = { close: vi.fn(async () => {}) };
    const serve = vi.fn(async () => handle);
    const serverOptions = {
      port: 3000,
      https: false,
      hostname: "0.0.0.0",
      logServerInfo: false,
    };

    const server = await runUtoopackDevServer(
      { serve },
      config,
      PROJECT_PATH,
      serverOptions,
    );
    expect(server).toBe(handle);
    expect(serve).toHaveBeenCalledWith({ config }, PROJECT_PATH, undefined, {
      ...serverOptions,
      returnHandle: true,
      handleSignals: false,
    });
  });

  it("rejects a development server without a close handle", async () => {
    const serve = vi.fn().mockResolvedValueOnce(undefined);
    await expect(
      runUtoopackDevServer({ serve }, config, PROJECT_PATH, { port: 3000 }),
    ).rejects.toThrow("did not return a closable development server");
  });

  it("selects a single mixed Project only with an explicit compatible publication API", async () => {
    const handle = { close: vi.fn(async () => {}) };
    const serve = vi.fn(async () => handle);
    const publish = vi.fn(async () => {});
    for (const version of [undefined, 2]) {
      expect(
        await tryRunUtoopackMixedProject(
          { serve, devServerBuildPublicationVersion: version },
          mixedConfig,
          PROJECT_PATH,
          { port: 3000 },
          publish,
        ),
      ).toBeUndefined();
    }
    expect(serve).not.toHaveBeenCalled();
    expect(
      await tryRunUtoopackMixedProject(
        { serve, devServerBuildPublicationVersion: 1 },
        mixedConfig,
        PROJECT_PATH,
        { port: 3000 },
        publish,
      ),
    ).toBe(handle);
    expect(serve).toHaveBeenCalledWith(
      { config: mixedConfig },
      PROJECT_PATH,
      undefined,
      expect.objectContaining({
        onBuild: expect.any(Function),
        returnHandle: true,
      }),
    );
  });

  it("allows fallback after an initial compilation error, and propagates cleanup and host failures", async () => {
    const diagnostic = Object.assign(new Error("missing import"), {
      name: "ModuleBuildError",
    });
    const cleanup = new AggregateError([
      diagnostic,
      new Error("lock release failed"),
    ]);
    const serve = vi
      .fn()
      .mockRejectedValueOnce(diagnostic)
      .mockRejectedValueOnce(cleanup)
      .mockImplementationOnce(async (_input, _cwd, _root, options) => {
        await options.onBuild({
          clientPaths: [],
          isRebuild: false,
          revision: 1,
          changedTargets: ["client", "server"],
          signal: new AbortController().signal,
        } satisfies DevServerBuildContext);
      });
    const run = () =>
      tryRunUtoopackMixedProject(
        { serve, devServerBuildPublicationVersion: 1 },
        mixedConfig,
        PROJECT_PATH,
        { port: 3000 },
        async () => {
          throw diagnostic;
        },
      );
    await expect(run()).resolves.toBeUndefined();
    await expect(run()).rejects.toBe(cleanup);
    await expect(run()).rejects.toBe(diagnostic);
  });

  it("closes the isolated server Project without starting a client when fallback startup is cancelled", async () => {
    const project = {
      close: vi.fn(async () => {}),
      failure: new Promise<never>(() => {}),
      ready: new Promise<void>(() => {}),
    };
    const starting = Promise.withResolvers<typeof project>();
    const started = Promise.withResolvers<void>();
    const start = vi
      .spyOn(serverProject, "startUtoopackServerProject")
      .mockImplementation(() => {
        started.resolve();
        return starting.promise;
      });
    const serve = vi.fn();
    try {
      const session = runEmbeddedDev(
        {
          cwd: PROJECT_PATH,
          config: mixedConfig,
          server: {
            port: 0,
            https: false,
            hostname: "localhost",
            logServerInfo: false,
          },
        },
        Promise.resolve({ serve }),
        { binding: "test", active: true },
      );
      await started.promise;
      const close = session.close();
      starting.resolve(project);
      await close;
      expect(serve).not.toHaveBeenCalled();
      expect(project.close).toHaveBeenCalledOnce();
      await expect(session.done).resolves.toBeUndefined();
    } finally {
      start.mockRestore();
    }
  });
});
