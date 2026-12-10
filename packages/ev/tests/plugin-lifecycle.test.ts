import { describe, expect, it, vi } from "vitest";
import { prepareFrameworkIR } from "../src/_internal/build/generated-ir/generated-contributions.js";
import { createBuildPlan } from "../src/_internal/build/plan/create-build-plan.js";
import {
  collectClientDevMiddlewares,
  collectPluginCliShortcuts,
  collectPluginHooks,
  createLatePluginContext,
  createPluginConfigView,
  runAfterBuildHooks,
  runBeforeBuildHooks,
  runConfigureHooks,
  runDevServerReadyHooks,
} from "../src/_internal/build/plugins/lifecycle.js";
import { resolveConfig } from "../src/config/index.js";
import {
  createPluginApplicationSettingContext,
  definePlugin,
  pluginOptions,
  prepareDefinedPluginApplicationSetting,
} from "../src/plugin/definition.js";
import type {
  BuildResult,
  Plugin,
  PluginHooks,
  PluginSetupContext,
} from "../src/plugin/index.js";

function createTestSetupContext(
  overrides: Partial<PluginSetupContext> = {},
): PluginSetupContext {
  const config = overrides.config ?? resolveConfig();
  return {
    mode: "production",
    cwd: "/project",
    config,
    logger: {} as PluginSetupContext["logger"],
    writeTypes: true,
    hasPlugin(pluginId) {
      return (config?.plugins ?? []).some((plugin) => plugin.id === pluginId);
    },
    getPluginIRState() {
      return undefined;
    },
    addWatchFile() {},
    ...overrides,
  };
}

describe("collectPluginHooks", () => {
  it("retires the setup context before disposing a partial plugin snapshot", async () => {
    const events: string[] = [];
    let retired = false;
    const context = createTestSetupContext({
      mode: "development",
      config: {} as PluginSetupContext["config"],
      addWatchFile(file: string) {
        if (!retired) events.push(`watch:${file}`);
      },
    });
    const plugins: Plugin[] = [
      {
        id: "first",
        setup(setupContext) {
          events.push("setup:first");
          return {
            dispose() {
              events.push("dispose:first");
              setupContext.addWatchFile("late-watch.txt");
            },
          };
        },
      },
      {
        id: "second",
        setup() {
          events.push("setup:second");
          throw new Error("setup blocked");
        },
      },
    ];

    await expect(
      collectPluginHooks(plugins, context, () => {
        events.push("beforeRollback");
        retired = true;
      }),
    ).rejects.toThrow("setup blocked");

    expect(events).toEqual([
      "setup:first",
      "setup:second",
      "beforeRollback",
      "dispose:first",
    ]);
  });

  it("disposes the failing plugin when another returned hook is invalid", async () => {
    const events: string[] = [];
    const context = createTestSetupContext({ mode: "development" });
    const plugin: Plugin = {
      id: "invalid-hooks",
      setup() {
        return {
          unknownHook() {},
          dispose() {
            events.push("dispose");
          },
        } as never;
      },
    };

    await expect(
      collectPluginHooks([plugin], context, () => {
        events.push("beforeRollback");
      }),
    ).rejects.toThrow(
      'Plugin "invalid-hooks" setup hook returned unknown hook "unknownHook"',
    );

    expect(events).toEqual(["beforeRollback", "dispose"]);
  });

  it("does not read an accessor dispose hook while rolling back invalid setup", async () => {
    let getterWasCalled = false;
    const setupResult = {};
    Object.defineProperty(setupResult, "dispose", {
      enumerable: true,
      get() {
        getterWasCalled = true;
        return () => {};
      },
    });
    const plugin: Plugin = {
      id: "accessor-dispose",
      setup() {
        return setupResult as never;
      },
    };
    const context = createTestSetupContext({ mode: "production" });

    await expect(collectPluginHooks([plugin], context)).rejects.toThrow(
      'setup hook returned "dispose" must be an enumerable own data property',
    );
    expect(getterWasCalled).toBe(false);
  });

  it("does not invoke a non-function dispose value while rolling back invalid setup", async () => {
    const events: string[] = [];
    const plugin: Plugin = {
      id: "invalid-dispose",
      setup() {
        return {
          dispose: {
            call() {
              events.push("invalid dispose");
            },
          },
        } as never;
      },
    };
    const context = createTestSetupContext({ mode: "production" });

    await expect(collectPluginHooks([plugin], context)).rejects.toThrow(
      "setup hook returned dispose must be a function",
    );
    expect(events).toEqual([]);
  });

  it("allows hooks objects to be reused independently of CLI contributions", async () => {
    const sharedHooks = { beforeBuild() {} };
    const context = createTestSetupContext({ mode: "production" });

    await expect(
      collectPluginHooks(
        [
          {
            id: "first",
            cliShortcuts: () => [{ key: "a", description: "first" }],
            setup: () => sharedHooks,
          },
          {
            id: "second",
            cliShortcuts: () => [{ key: "b", description: "second" }],
            setup: () => sharedHooks,
          },
        ],
        context,
      ),
    ).resolves.toEqual([sharedHooks, sharedHooks]);
  });

  it("allows the same hooks object to be reused across setup snapshots", async () => {
    const sharedHooks = { beforeBuild() {} };
    const context = createTestSetupContext({ mode: "production" });

    const plugin: Plugin = {
      id: "reused-hooks",
      cliShortcuts: () => [{ key: "r", description: "reload" }],
      setup: () => sharedHooks,
    };
    const first = await collectPluginHooks([plugin], context);
    expect(first).toEqual([sharedHooks]);
    await expect(collectPluginHooks([plugin], context)).resolves.toEqual([
      sharedHooks,
    ]);
  });

  it("exposes one isolated frozen config view to setup and lifecycle hooks", async () => {
    const observedConfigs: unknown[] = [];
    const pathRewrite = (requestPath: string) => requestPath;
    const plugin: Plugin = {
      id: "immutable-context",
      dependencies: ["dependency"],
      setup(ctx) {
        observedConfigs.push(ctx.config);
        expect(Object.isFrozen(ctx.config)).toBe(true);
        expect(Object.isFrozen(ctx.config.server)).toBe(true);
        expect(Object.isFrozen(ctx.config.plugins)).toBe(true);
        expect(Object.isFrozen(ctx.config.plugins[1])).toBe(true);
        expect(Object.isFrozen(ctx.config.plugins[1]?.dependencies)).toBe(true);
        expect(ctx.config.dev.proxy[0]?.pathRewrite).toBe(pathRewrite);
        expect(Object.isFrozen(pathRewrite)).toBe(false);
        expect(() => {
          (ctx.config.plugins as Plugin[]).splice(0, 1);
        }).toThrow(TypeError);
        expect(() => {
          (ctx.config.server as { basepath: string }).basepath = "/mutated";
        }).toThrow(TypeError);
        return {
          beforeBuild(buildContext) {
            observedConfigs.push(buildContext.config);
            expect(() => {
              (buildContext.config.plugins as Plugin[]).push({
                id: "late-plugin",
              });
            }).toThrow(TypeError);
          },
        };
      },
    };
    const dependency: Plugin = { id: "dependency" };
    const config = resolveConfig({
      plugins: [dependency, plugin],
      server: { basepath: "/api" },
      dev: {
        proxy: [
          {
            context: ["/api"],
            target: "http://localhost:8080",
            pathRewrite,
          },
        ],
      },
    });
    const context = createTestSetupContext({
      mode: "production",
      config,
    });

    const hooks = await collectPluginHooks(config.plugins, context);
    await runBeforeBuildHooks(hooks, context, false);
    observedConfigs.push(createLatePluginContext(context).config);

    expect(observedConfigs).toHaveLength(3);
    expect(new Set(observedConfigs).size).toBe(1);
    expect(observedConfigs[0]).not.toBe(config);
    expect(config.server.basepath).toBe("/api");
    expect(config.plugins.map((installed) => installed.id)).toEqual([
      "dependency",
      "immutable-context",
    ]);
  });

  it("hides defined-plugin Application options from other plugin contexts", () => {
    const secret = definePlugin({
      id: "secret-options",
      application: pluginOptions<{ token: string }>(),
    })({ token: "build-only-secret" });
    const config = resolveConfig({ plugins: [secret] });
    prepareDefinedPluginApplicationSetting(
      config.plugins[0] as object,
      createPluginApplicationSettingContext(config),
    );

    const view = createPluginConfigView(config);
    const visiblePlugin = view.plugins[0] as object;
    expect(
      Reflect.get(visiblePlugin, Symbol.for("@evjs/ev/defined-plugin-runtime")),
    ).toBeUndefined();
    expect(Reflect.ownKeys(visiblePlugin)).toEqual(["id"]);
  });

  it("isolates frozen context shells and flags between plugins", async () => {
    const callerFlags = { feature: ["one"] };
    const setupContexts: object[] = [];
    const beforeBuildContexts: object[] = [];
    const plugins: Plugin[] = [
      {
        id: "context-mutator",
        setup(ctx) {
          setupContexts.push(ctx);
          expect(Object.isFrozen(ctx)).toBe(true);
          expect(Object.isFrozen(ctx.flags)).toBe(true);
          expect(Object.isFrozen(ctx.flags?.feature)).toBe(true);
          expect(() => {
            (ctx as { cwd: string }).cwd = "/mutated";
          }).toThrow(TypeError);
          expect(() => {
            (ctx as { addWatchFile(file: string): void }).addWatchFile =
              () => {};
          }).toThrow(TypeError);
          expect(() => {
            (ctx.flags?.feature as string[]).push("mutated");
          }).toThrow(TypeError);
          return {
            beforeBuild(buildContext) {
              beforeBuildContexts.push(buildContext);
              expect(Object.isFrozen(buildContext)).toBe(true);
              expect(() => {
                (buildContext as { isRebuild: boolean }).isRebuild = true;
              }).toThrow(TypeError);
            },
          };
        },
      },
      {
        id: "context-observer",
        setup(ctx) {
          setupContexts.push(ctx);
          expect(ctx.cwd).toBe("/project");
          expect(ctx.flags?.feature).toEqual(["one"]);
          return {
            beforeBuild(buildContext) {
              beforeBuildContexts.push(buildContext);
              expect(buildContext.cwd).toBe("/project");
              expect(buildContext.isRebuild).toBe(false);
              expect(buildContext.flags?.feature).toEqual(["one"]);
            },
          };
        },
      },
    ];
    const context = createTestSetupContext({
      mode: "production",
      config: resolveConfig({ plugins }),
      flags: callerFlags,
    });

    const hooks = await collectPluginHooks(plugins, context);
    await runBeforeBuildHooks(hooks, context, false);

    expect(setupContexts[0]).not.toBe(setupContexts[1]);
    expect(beforeBuildContexts[0]).not.toBe(beforeBuildContexts[1]);
    expect(callerFlags).toEqual({ feature: ["one"] });
    expect(Object.isFrozen(callerFlags)).toBe(false);
    expect(Object.isFrozen(callerFlags.feature)).toBe(false);
  });

  it("rejects accessors in a resolved plugin config snapshot", () => {
    const config = resolveConfig();
    Object.defineProperty(config.server, "basepath", {
      configurable: true,
      enumerable: true,
      get() {
        return "/api";
      },
    });

    expect(() => createPluginConfigView(config)).toThrow(
      "[evjs] Resolved plugin context config.server.basepath must be a data property, not an accessor.",
    );
  });
});

describe("collectPluginCliShortcuts", () => {
  const context = createTestSetupContext({
    mode: "development",
    config: {} as PluginSetupContext["config"],
  });

  it("rejects configureShortcuts returned from setup without invoking accessors", async () => {
    let getterCalls = 0;
    const hooks: Record<string, unknown> = {};
    Object.defineProperty(hooks, "configureShortcuts", {
      configurable: true,
      enumerable: true,
      get() {
        getterCalls += 1;
        return () => [];
      },
    });

    await expect(
      collectPluginHooks(
        [{ id: "shortcut-getter", setup: () => hooks as PluginHooks }],
        context,
      ),
    ).rejects.toThrow('setup hook returned "configureShortcuts"');
    expect(getterCalls).toBe(0);
  });

  it("collects shortcuts from every plugin descriptor in order", async () => {
    const plugins: Plugin[] = [
      {
        id: "a",
        cliShortcuts() {
          return [{ key: "u", description: "show url", action() {} }];
        },
      },
      {
        id: "b",
        cliShortcuts() {
          return [
            { key: "o", description: "open", action() {} },
            { key: "c", description: "clear", action() {} },
          ];
        },
      },
    ];

    const shortcuts = await collectPluginCliShortcuts(plugins);

    expect(shortcuts.map((s) => s.key)).toEqual(["u", "o", "c"]);
  });

  it("tolerates plugins that omit cliShortcuts or return an empty list", async () => {
    const plugins: Plugin[] = [
      { id: "none", setup() {} },
      {
        id: "empty",
        cliShortcuts: () => [],
      },
      {
        id: "first",
        cliShortcuts() {
          return [{ key: "q", description: "quit", action() {} }];
        },
      },
    ];

    const shortcuts = await collectPluginCliShortcuts(plugins);

    expect(shortcuts.map((s) => s.key)).toEqual(["q"]);
  });

  it("awaits an async cliShortcuts contribution", async () => {
    const plugins: Plugin[] = [
      {
        id: "async",
        async cliShortcuts() {
          return [{ key: "r", description: "restart", action() {} }];
        },
      },
    ];

    const shortcuts = await collectPluginCliShortcuts(plugins);

    expect(shortcuts.map((s) => s.key)).toEqual(["r"]);
  });

  it("normalizes registration keys before returning descriptors", async () => {
    const shortcuts = await collectPluginCliShortcuts([
      {
        id: "normalized",
        cliShortcuts() {
          return [{ key: " R ", description: "restart", action() {} }];
        },
      },
    ]);
    expect(shortcuts.map((shortcut) => shortcut.key)).toEqual(["r"]);
    expect(Object.isFrozen(shortcuts[0])).toBe(true);
  });

  it("rejects invalid hook results and descriptors with plugin diagnostics", async () => {
    const sparseShortcuts: unknown[] = [];
    sparseShortcuts.length = 1;
    const invalidResults: unknown[] = [
      null,
      sparseShortcuts,
      [{ key: "open", description: "multi" }],
      [{ key: "q", description: "" }],
      [{ key: "q", description: "quit", action: "not-a-function" }],
    ];

    for (const [index, result] of invalidResults.entries()) {
      await expect(
        collectPluginCliShortcuts([
          { id: `invalid-${index}`, cliShortcuts: () => result as never },
        ]),
      ).rejects.toThrow(`Plugin "invalid-${index}" cliShortcuts`);
    }
  });

  it("can isolate an invalid plugin while collecting later shortcuts", async () => {
    const onError = vi.fn();

    const shortcuts = await collectPluginCliShortcuts(
      [
        { id: "invalid", cliShortcuts: () => null as never },
        {
          id: "valid",
          cliShortcuts: () => [{ key: "u", description: "show url" }],
        },
      ],
      { onError },
    );

    expect(onError).toHaveBeenCalledOnce();
    expect(shortcuts.map((shortcut) => shortcut.key)).toEqual(["u"]);
  });

  it("identifies a plugin whose cliShortcuts contribution throws", async () => {
    await expect(
      collectPluginCliShortcuts([
        {
          id: "throwing-shortcuts",
          cliShortcuts() {
            throw new Error("contribution failed");
          },
        },
      ]),
    ).rejects.toThrow(
      'Plugin "throwing-shortcuts" cliShortcuts contribution failed: contribution failed',
    );
  });
});

describe("runDevServerReadyHooks", () => {
  it("awaits hooks in order with isolated frozen contexts", async () => {
    const abortController = new AbortController();
    const events: string[] = [];
    const contexts: object[] = [];
    const observedReceivers: unknown[] = [];
    const first: PluginHooks = {
      async devServerReady(ctx) {
        observedReceivers.push(this);
        contexts.push(ctx);
        events.push(`first:${ctx.origin}`);
        expect(ctx.mode).toBe("development");
        expect(ctx.signal).toBe(abortController.signal);
        expect(Object.isFrozen(ctx)).toBe(true);
        expect(() => {
          (ctx as { origin: string }).origin = "mutated";
        }).toThrow(TypeError);
        await Promise.resolve();
        events.push("first:done");
      },
    };
    const second: PluginHooks = {
      devServerReady(ctx) {
        observedReceivers.push(this);
        contexts.push(ctx);
        events.push(`second:${ctx.origin}`);
      },
    };
    const context = createTestSetupContext({ mode: "development" });

    await runDevServerReadyHooks(
      [first, second],
      context,
      "dev-server",
      abortController.signal,
    );

    expect(events).toEqual([
      "first:dev-server",
      "first:done",
      "second:dev-server",
    ]);
    expect(contexts[0]).not.toBe(contexts[1]);
    expect(observedReceivers).toEqual([first, second]);
  });

  it("does not start later hooks after the Session signal aborts", async () => {
    const abortController = new AbortController();
    const events: string[] = [];
    const context = createTestSetupContext({ mode: "development" });

    await runDevServerReadyHooks(
      [
        {
          devServerReady({ signal }) {
            events.push("first");
            abortController.abort();
            expect(signal.aborted).toBe(true);
          },
        },
        {
          devServerReady() {
            events.push("second");
          },
        },
      ],
      context,
      "dev-server",
      abortController.signal,
    );

    expect(events).toEqual(["first"]);
  });

  it("suggests the supported casing for devServerReady", async () => {
    const context = createTestSetupContext({ mode: "development" });

    await expect(
      collectPluginHooks(
        [
          {
            id: "ready-casing",
            setup: () => ({ devserverready() {} }) as never,
          },
        ],
        context,
      ),
    ).rejects.toThrow('Use "devServerReady" instead');
  });
});

describe("collectClientDevMiddlewares", () => {
  it("flattens middleware in plugin order with a frozen session context", async () => {
    const abortController = new AbortController();
    const events: string[] = [];
    const firstMiddleware = vi.fn();
    const secondMiddleware = vi.fn();
    const context = createTestSetupContext({ mode: "development" });

    const middlewares = await collectClientDevMiddlewares(
      [
        {
          clientDevMiddleware(ctx) {
            events.push("first");
            expect(ctx.signal).toBe(abortController.signal);
            expect(Object.isFrozen(ctx)).toBe(true);
            return [firstMiddleware, secondMiddleware];
          },
        },
        {
          async clientDevMiddleware() {
            events.push("second");
            return () => {};
          },
        },
      ],
      context,
      abortController.signal,
    );

    expect(events).toEqual(["first", "second"]);
    expect(middlewares).toHaveLength(3);
    expect(middlewares.slice(0, 2)).toEqual([
      firstMiddleware,
      secondMiddleware,
    ]);
  });

  it("rejects invalid middleware contributions", async () => {
    const context = createTestSetupContext({ mode: "development" });

    await expect(
      collectClientDevMiddlewares(
        [
          {
            clientDevMiddleware: (() => ["invalid"]) as never,
          },
        ],
        context,
        new AbortController().signal,
      ),
    ).rejects.toThrow(
      "clientDevMiddleware hook must return a middleware function",
    );
  });
});

describe("runAfterBuildHooks", () => {
  it("invokes afterBuild as a method on its hooks object", async () => {
    let observedThis: unknown;
    const hook: PluginHooks = {
      afterBuild() {
        observedThis = this;
      },
    };

    await runAfterBuildHooks([hook], {} as BuildResult);

    expect(observedThis).toBe(hook);
  });
});

describe("revision-scoped IR state and hasPlugin", () => {
  const minimalGraph = {
    version: 1,
    applications: {},
    pages: {},
    routes: [],
    documents: [],
    serverRoutes: [],
    serverFunctions: [],
    serverMiddlewares: [],
    entries: [],
    plugins: {},
  } as const;

  it("exposes hasPlugin across configure, emitIR, setup, and late hooks even when plugin descriptors are cloned", async () => {
    const observed: Record<string, boolean> = {};
    const helper: Plugin = { id: "helper" };
    const consumer: Plugin = {
      id: "consumer",
      configure(config, ctx) {
        observed.configureHelper = ctx.hasPlugin("helper");
        observed.configureMissing = ctx.hasPlugin("missing");
        return config;
      },
      emitIR(ctx) {
        observed.emitIRHelper = ctx.hasPlugin("helper");
        observed.emitIRMissing = ctx.hasPlugin("missing");
      },
      setup(ctx) {
        observed.setupHelper = ctx.hasPlugin("helper");
        observed.setupMissing = ctx.hasPlugin("missing");
        return {
          beforeBuild(lateCtx) {
            observed.beforeBuildHelper = lateCtx.hasPlugin("helper");
            observed.beforeBuildMissing = lateCtx.hasPlugin("missing");
          },
        };
      },
    };

    const configured = await runConfigureHooks(
      { plugins: [helper, consumer] },
      { mode: "production", cwd: "/project" },
    );
    const config = resolveConfig(configured);
    const setupContext = createTestSetupContext({ config });
    const prepared = await prepareFrameworkIR({
      cwd: "/project",
      mode: "production",
      config,
      graph: minimalGraph as never,
      plan: createBuildPlan(config, minimalGraph as never, {
        mode: "production",
      }),
      plugins: config.plugins,
      pluginContext: setupContext,
    });
    const hooks = await collectPluginHooks(
      config.plugins,
      setupContext,
      undefined,
      prepared.pluginStates,
    );
    await runBeforeBuildHooks(hooks, setupContext, false);

    expect(observed).toEqual({
      configureHelper: true,
      configureMissing: false,
      emitIRHelper: true,
      emitIRMissing: false,
      setupHelper: true,
      setupMissing: false,
      beforeBuildHelper: true,
      beforeBuildMissing: false,
    });
  });

  it("isolates emit.state per plugin and delivers upstream state via getPluginIRState", async () => {
    const producerState = { token: "rev-1", map: new Map([["a", 1]]) };
    const seen: Record<string, unknown> = {};
    const producer: Plugin = {
      id: "producer",
      emitIR(ctx) {
        ctx.emit.state(producerState);
      },
      setup(ctx) {
        seen.producerOwn = ctx.irState;
      },
    };
    const consumer: Plugin = {
      id: "consumer",
      dependencies: ["producer"],
      emitIR(ctx) {
        seen.consumerEmitReadProducer = ctx.getPluginIRState("producer");
        seen.consumerEmitReadMissing = ctx.getPluginIRState("absent");
        ctx.emit.state({ derived: true });
      },
      setup(ctx) {
        seen.consumerOwn = ctx.irState;
        seen.consumerSetupReadProducer = ctx.getPluginIRState("producer");
      },
    };
    const bystander: Plugin = {
      id: "bystander",
      setup(ctx) {
        seen.bystanderOwn = ctx.irState;
      },
    };

    const config = resolveConfig({ plugins: [producer, consumer, bystander] });
    const setupContext = createTestSetupContext({ config });
    const prepared = await prepareFrameworkIR({
      cwd: "/project",
      mode: "production",
      config,
      graph: minimalGraph as never,
      plan: createBuildPlan(config, minimalGraph as never, {
        mode: "production",
      }),
      plugins: config.plugins,
      pluginContext: setupContext,
    });
    await collectPluginHooks(
      config.plugins,
      setupContext,
      undefined,
      prepared.pluginStates,
    );

    expect(seen.producerOwn).toBe(producerState);
    expect(seen.consumerEmitReadProducer).toBe(producerState);
    expect(seen.consumerEmitReadMissing).toBeUndefined();
    expect(seen.consumerOwn).toEqual({ derived: true });
    expect(seen.consumerSetupReadProducer).toBe(producerState);
    expect(seen.bystanderOwn).toBeUndefined();
  });

  it("rejects duplicate emit.state(), late emit.state(), and out-of-order getPluginIRState()", async () => {
    const duplicatePlugin: Plugin = {
      id: "dup",
      emitIR(ctx) {
        ctx.emit.state({ first: true });
        ctx.emit.state({ second: true });
      },
    };
    const dupConfig = resolveConfig({ plugins: [duplicatePlugin] });
    await expect(
      prepareFrameworkIR({
        cwd: "/project",
        mode: "production",
        config: dupConfig,
        graph: minimalGraph as never,
        plan: createBuildPlan(dupConfig, minimalGraph as never, {
          mode: "production",
        }),
        plugins: dupConfig.plugins,
        pluginContext: createTestSetupContext({ config: dupConfig }),
      }),
    ).rejects.toThrow('Plugin "dup" already called emit.state()');

    let escapedEmitState: ((value: unknown) => void) | undefined;
    const latePlugin: Plugin = {
      id: "late",
      emitIR(ctx) {
        escapedEmitState = ctx.emit.state;
      },
    };
    const lateConfig = resolveConfig({ plugins: [latePlugin] });
    await prepareFrameworkIR({
      cwd: "/project",
      mode: "production",
      config: lateConfig,
      graph: minimalGraph as never,
      plan: createBuildPlan(lateConfig, minimalGraph as never, {
        mode: "production",
      }),
      plugins: lateConfig.plugins,
      pluginContext: createTestSetupContext({ config: lateConfig }),
    });
    expect(() => escapedEmitState?.({ leaked: true })).toThrow(
      'Plugin "late" cannot call emit.state() after emitIR() has completed.',
    );

    const earlyReader: Plugin = {
      id: "early-reader",
      emitIR(ctx) {
        ctx.getPluginIRState("later-producer");
      },
    };
    const laterProducer: Plugin = {
      id: "later-producer",
      emitIR(ctx) {
        ctx.emit.state({ ok: true });
      },
    };
    const orderConfig = resolveConfig({
      plugins: [earlyReader, laterProducer],
    });
    await expect(
      prepareFrameworkIR({
        cwd: "/project",
        mode: "production",
        config: orderConfig,
        graph: minimalGraph as never,
        plan: createBuildPlan(orderConfig, minimalGraph as never, {
          mode: "production",
        }),
        plugins: orderConfig.plugins,
        pluginContext: createTestSetupContext({ config: orderConfig }),
      }),
    ).rejects.toThrow(
      'Plugin "early-reader" read IR state of "later-producer" before "later-producer" ran emitIR()',
    );
  });
});
