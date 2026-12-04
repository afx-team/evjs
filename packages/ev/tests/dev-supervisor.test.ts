import { randomInt } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BundlerAdapter,
  BundlerDevContext,
  BundlerDevController,
} from "../src/_internal/build/bundler/contracts.js";
import { type DevOptions, dev } from "../src/_internal/build/commands.js";
import { reserveClientDevMiddlewareUpstreamPort } from "../src/_internal/build/dev/client-middleware-server.js";
import * as devWatch from "../src/_internal/build/dev/watch.js";
import type { Config } from "../src/config/index.js";
import type { Plugin, PluginCliShortcut } from "../src/plugin/index.js";

const capabilities = {
  build: { server: true, rsc: true, ppr: true },
} as const;

interface ControlledBundler {
  adapter: BundlerAdapter<Record<string, never>>;
  readonly events: string[];
  readonly rejectDone: Array<(error: Error) => void>;
  readonly starts: BundlerDevContext<Record<string, never>>[];
  active: number;
  maxActive: number;
}

const temporaryProjects = new Set<string>();

function createControlledBundler(
  options: {
    origin?: (index: number) => string;
    beforeStart?: (
      context: BundlerDevContext<Record<string, never>>,
      index: number,
      events: string[],
    ) => void | Promise<void>;
    beforeClose?: (index: number) => Promise<void>;
  } = {},
): ControlledBundler {
  const controlled: ControlledBundler = {
    events: [],
    rejectDone: [],
    starts: [],
    active: 0,
    maxActive: 0,
    adapter: undefined as never,
  };
  controlled.adapter = {
    name: "controlled",
    capabilities,
    async build() {
      return {};
    },
    async dev(context): Promise<BundlerDevController> {
      const index = controlled.starts.length + 1;
      controlled.starts.push(context);
      await options.beforeStart?.(context, index, controlled.events);
      controlled.active += 1;
      controlled.maxActive = Math.max(controlled.maxActive, controlled.active);
      controlled.events.push(`start:${index}`);
      let closed = false;
      let resolveDone!: () => void;
      let rejectDone!: (error: Error) => void;
      const done = new Promise<void>((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
      });
      controlled.rejectDone.push(rejectDone);
      return {
        origin:
          options.origin?.(index) ??
          `http://localhost:${context.config.dev.port}`,
        done,
        async close() {
          if (closed) return;
          closed = true;
          await options.beforeClose?.(index);
          controlled.active -= 1;
          controlled.events.push(`close:${index}`);
          resolveDone();
        },
      };
    },
  };
  return controlled;
}

async function createProject(
  options: { page?: boolean } = {},
): Promise<string> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "evjs-supervisor-"));
  temporaryProjects.add(cwd);
  await fs.writeFile(path.join(cwd, "index.html"), '<div id="app"></div>');
  await fs.writeFile(
    path.join(cwd, "package.json"),
    `${JSON.stringify({ name: "supervisor-test", private: true }, null, 2)}\n`,
  );
  if (options.page) {
    await fs.mkdir(path.join(cwd, "src/pages"), { recursive: true });
    await fs.writeFile(
      path.join(cwd, "src/pages/page.tsx"),
      "export default function Page() { return null; }\n",
    );
  }
  return cwd;
}

function createJsonConfigLoader(
  configFile: string,
  onLoad?: () => void,
): NonNullable<DevOptions<Record<string, never>>["loadConfig"]> {
  return async (
    _cwd: string,
    context?: { onDependency(file: string): void },
  ) => {
    onLoad?.();
    context?.onDependency(configFile);
    return JSON.parse(await fs.readFile(configFile, "utf-8")) as Config<
      Record<string, never>
    >;
  };
}

async function stopDev(run: Promise<void>): Promise<void> {
  process.emit("SIGINT");
  await run;
}

function installFakeTTYStdin(): {
  input: PassThrough;
  restore(): void;
} {
  const originalDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");
  const originalCI = process.env.CI;
  const input = new PassThrough();
  Object.defineProperty(input, "isTTY", { value: true });
  Object.defineProperty(input, "setRawMode", { value: () => {} });
  Object.defineProperty(process, "stdin", {
    configurable: true,
    value: input,
  });
  delete process.env.CI;

  return {
    input,
    restore() {
      input.destroy();
      if (originalDescriptor) {
        Object.defineProperty(process, "stdin", originalDescriptor);
      }
      if (originalCI === undefined) delete process.env.CI;
      else process.env.CI = originalCI;
    },
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    [...temporaryProjects].map((cwd) =>
      fs.rm(cwd, { recursive: true, force: true }),
    ),
  );
  temporaryProjects.clear();
});

describe("immutable dev supervisor", { timeout: 15_000 }, () => {
  it("keeps the browser listener bound while replacing its client Session", async () => {
    const cwd = await createProject();
    const configFile = path.join(cwd, "dev-config.json");
    const [port, serverPort] = await Promise.all([
      reserveClientDevMiddlewareUpstreamPort(),
      reserveClientDevMiddlewareUpstreamPort(),
    ]);
    const server = { dev: { port: serverPort } };
    const devOptions = { port, https: false };
    await fs.writeFile(configFile, JSON.stringify({ dev: devOptions, server }));
    const replacementStart = Promise.withResolvers<void>();
    const controlled = createControlledBundler({
      async beforeStart(context, index) {
        if (index === 2) await replacementStart.promise;
        if (!context.clientListener) throw new Error("Missing public listener");
        context.clientListener.attach({
          signal: context.signal,
          middlewares: [
            (_request, response) => {
              response.end(`session ${index}`);
            },
          ],
          upstream: { hostname: "127.0.0.1", port: 1 },
        });
      },
    });
    const run = dev(undefined, {
      cwd,
      bundler: { ...controlled.adapter, devClientListener: {} },
      loadConfig: createJsonConfigLoader(configFile),
      reloadInitialConfig: true,
    });
    try {
      await vi.waitFor(() => expect(controlled.active).toBe(1));
      const origin = controlled.starts[0].clientListener?.origin;
      if (!origin) throw new Error("Missing public origin");
      await expect(
        fetch(origin).then((response) => response.text()),
      ).resolves.toBe("session 1");
      await fs.writeFile(
        configFile,
        JSON.stringify({
          dev: {
            ...devOptions,
            proxy: [{ context: ["/api"], target: "http://localhost" }],
          },
          server,
        }),
      );
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(2));
      const unavailable = await fetch(origin);
      expect(unavailable.status).toBe(503);
      expect(await unavailable.text()).toBe(
        "[evjs] Development session is starting.",
      );
      const navigation = await fetch(origin, {
        headers: { accept: "text/html" },
      });
      expect(navigation.status).toBe(503);
      expect(navigation.headers.get("content-type")).toContain("text/html");
      expect(await navigation.text()).toContain(
        'src="/.well-known/evjs/session.js"',
      );
      replacementStart.resolve();
      await vi.waitFor(() => expect(controlled.active).toBe(1));
      expect(controlled.starts[1].clientListener?.origin).toBe(origin);
      await expect(
        fetch(origin).then((response) => response.text()),
      ).resolves.toBe("session 2");
    } finally {
      replacementStart.resolve();
      await stopDev(run);
    }
  });

  it("answers API requests while the bundler closes and the next Session starts", async () => {
    const cwd = await createProject();
    const routeDir = path.join(cwd, "src/apis/health");
    await fs.mkdir(routeDir, { recursive: true });
    await fs.writeFile(
      path.join(routeDir, "api.ts"),
      'export function POST() { return new Response("ok"); }',
    );
    const configFile = path.join(cwd, "dev-config.json");
    const server = {
      dev: { port: await reserveClientDevMiddlewareUpstreamPort() },
    };
    await fs.writeFile(configFile, JSON.stringify({ server }));
    const oldBundlerClosing = Promise.withResolvers<void>();
    const allowClose = Promise.withResolvers<void>();
    const allowStart = Promise.withResolvers<void>();
    const controlled = createControlledBundler({
      async beforeClose(index) {
        if (index !== 1) return;
        oldBundlerClosing.resolve();
        await allowClose.promise;
      },
      async beforeStart(_context, index) {
        if (index === 2) await allowStart.promise;
      },
    });
    const run = dev(undefined, {
      cwd,
      bundler: controlled.adapter,
      loadConfig: createJsonConfigLoader(configFile),
      reloadInitialConfig: true,
    });
    try {
      await vi.waitFor(() => expect(controlled.active).toBe(1));
      const apiUrl = `http://127.0.0.1:${controlled.starts[0].config.server.dev.port}/health`;
      const request = () =>
        fetch(apiUrl, {
          method: "POST",
          body: "test",
          signal: AbortSignal.timeout(2_000),
        });
      await fs.writeFile(
        configFile,
        JSON.stringify({
          server,
          dev: { proxy: [{ context: ["/other"], target: "http://localhost" }] },
        }),
      );
      await oldBundlerClosing.promise;
      const lateProxyRequest = await request();
      expect(lateProxyRequest.status).toBe(503);
      expect(await lateProxyRequest.text()).toContain(
        "Development session is starting.",
      );
      allowClose.resolve();
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(2));
      const requestDuringStartup = await request();
      expect(requestDuringStartup.status).toBe(503);
      await requestDuringStartup.text();
    } finally {
      allowClose.resolve();
      allowStart.resolve();
      await stopDev(run);
    }
  });

  it("reports the active local dev URL and omits it during startup and replacement", async () => {
    const cwd = await createProject();
    const configFile = path.join(cwd, "dev-config.json");
    await fs.writeFile(configFile, "{}\n");
    const firstStart = Promise.withResolvers<void>();
    const replacementStart = Promise.withResolvers<void>();
    const origin = (index: number) => `https://localhost:${4100 + index}`;
    const controlled = createControlledBundler({
      origin,
      beforeStart(_context, index) {
        return index === 1 ? firstStart.promise : replacementStart.promise;
      },
    });
    const run = dev(undefined, {
      cwd,
      bundler: controlled.adapter,
      loadConfig: createJsonConfigLoader(configFile),
      reloadInitialConfig: true,
    });
    const duplicate = () =>
      dev(undefined, { cwd, bundler: controlled.adapter });

    try {
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));
      await expect(duplicate()).rejects.toThrow(
        "Check the original terminal for startup status and the dev URL.",
      );
      firstStart.resolve();
      await vi.waitFor(async () => {
        await expect(duplicate()).rejects.toThrow(
          `Local dev server: ${origin(1)}`,
        );
      });

      await fs.writeFile(
        configFile,
        JSON.stringify({
          dev: {
            proxy: [{ context: ["/api"], target: "https://api.example.com" }],
          },
        }),
      );
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(2));
      await expect(duplicate()).rejects.toThrow(
        "Check the original terminal for startup status and the dev URL.",
      );
      replacementStart.resolve();
      await vi.waitFor(async () => {
        await expect(duplicate()).rejects.toThrow(
          `Local dev server: ${origin(2)}`,
        );
      });
    } finally {
      firstStart.resolve();
      replacementStart.resolve();
      await stopDev(run);
    }
  });

  it("plans plugin IR before setting up the accepted Session", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler();
    const events = controlled.events;
    const plugin: Plugin<Record<string, never>> = {
      id: "session-planning-order",
      configure(config) {
        events.push("configure");
        return config;
      },
      emitIR() {
        events.push("emitIR");
      },
      setup() {
        events.push("setup");
        return {
          dispose() {
            events.push("dispose");
          },
        };
      },
    };

    const run = dev(
      { plugins: [plugin] },
      { cwd, bundler: controlled.adapter },
    );
    await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));
    await stopDev(run);

    expect(events).toEqual([
      "configure",
      "emitIR",
      "setup",
      "start:1",
      "close:1",
      "dispose",
    ]);
  });

  it("binds plugin shortcuts to the controller origin and closes the supervisor", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler();
    const fakeStdin = installFakeTTYStdin();
    const observedOrigins: string[] = [];
    const dispose = vi.fn();
    const cliShortcuts = vi.fn(() => [
      {
        key: "q",
        description: "stop dev",
        async action(session: { origin: string; close(): Promise<void> }) {
          observedOrigins.push(session.origin);
          await session.close();
        },
      },
    ]);
    const plugin: Plugin<Record<string, never>> = {
      id: "session-shortcut",
      cliShortcuts,
      setup() {
        return { dispose };
      },
    };
    const run = dev(
      { plugins: [plugin] },
      { cwd, bundler: controlled.adapter },
    );

    try {
      await vi.waitFor(() => expect(cliShortcuts).toHaveBeenCalledOnce());
      fakeStdin.input.write("q\n");
      await run;

      expect(observedOrigins).toEqual([
        `http://localhost:${controlled.starts[0]?.config.dev.port}`,
      ]);
      expect(controlled.events).toEqual(["start:1", "close:1"]);
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      if (controlled.active > 0) await stopDev(run).catch(() => {});
      fakeStdin.restore();
    }
  });

  it("binds shortcuts while devServerReady is pending and aborts it on shortcut close", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler();
    const fakeStdin = installFakeTTYStdin();
    const initialDataListeners = fakeStdin.input.listenerCount("data");
    const events: string[] = [];
    const plugin: Plugin<Record<string, never>> = {
      id: "pending-ready-shortcut",
      cliShortcuts() {
        events.push("contribute");
        return [
          {
            key: "q",
            description: "close pending ready session",
            async action(session) {
              events.push("shortcut:close");
              await session.close();
              events.push("shortcut:closed");
            },
          },
        ];
      },
      setup() {
        events.push("setup");
        return {
          devServerReady({ signal }) {
            events.push("ready");
            return new Promise<void>((resolve) => {
              const onAbort = () => {
                events.push("ready:aborted");
                resolve();
              };
              if (signal.aborted) onAbort();
              else signal.addEventListener("abort", onAbort, { once: true });
            });
          },
          dispose() {
            events.push("dispose");
          },
        };
      },
    };
    const run = dev(
      { plugins: [plugin] },
      { cwd, bundler: controlled.adapter },
    );

    try {
      await vi.waitFor(() => {
        expect(events).toContain("ready");
        expect(events).toContain("contribute");
        expect(fakeStdin.input.listenerCount("data")).toBeGreaterThan(
          initialDataListeners,
        );
      });
      fakeStdin.input.write("q\n");
      await run;

      expect(events).toContain("shortcut:closed");
      expect(events.indexOf("ready:aborted")).toBeGreaterThan(
        events.indexOf("shortcut:close"),
      );
      expect(events.indexOf("dispose")).toBeGreaterThan(
        events.indexOf("ready:aborted"),
      );
      expect(controlled.events).toEqual(["start:1", "close:1"]);
    } finally {
      if (controlled.active > 0) await stopDev(run).catch(() => {});
      fakeStdin.restore();
    }
  });

  it("replays devServerReady only when the Supervisor replaces a Session", async () => {
    const cwd = await createProject();
    const configFile = path.join(cwd, "dev-config.ts");
    const packageFile = path.join(cwd, "package.json");
    await fs.writeFile(configFile, "v1\n");
    const controlled = createControlledBundler();
    const events: string[] = [];
    let loads = 0;
    const createPlugin = (label: "v1" | "v2"): Plugin => ({
      id: "session-ready",
      setup() {
        events.push(`setup:${label}`);
        return {
          async devServerReady({ signal }) {
            events.push(`ready:${label}`);
            if (label !== "v1") return;
            await new Promise<void>((resolve) => {
              const onAbort = () => {
                events.push("abort:v1");
                resolve();
              };
              if (signal.aborted) onAbort();
              else signal.addEventListener("abort", onAbort, { once: true });
            });
            events.push("settled:v1");
          },
          dispose() {
            events.push(`dispose:${label}`);
          },
        };
      },
    });
    let currentConfig: Config = { plugins: [createPlugin("v1")] };
    const run = dev(undefined, {
      cwd,
      bundler: controlled.adapter,
      reloadInitialConfig: true,
      loadConfig(_cwd, context) {
        loads += 1;
        context?.onDependency(configFile);
        return currentConfig;
      },
    });

    try {
      await vi.waitFor(() => expect(events).toContain("ready:v1"));

      const packageSource = await fs.readFile(packageFile, "utf-8");
      await fs.writeFile(packageFile, `${packageSource.trim()}\n\n`);
      await vi.waitFor(() => expect(loads).toBe(2));
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(controlled.starts).toHaveLength(1);
      expect(events.filter((event) => event === "ready:v1")).toHaveLength(1);

      currentConfig = {
        dev: {
          proxy: [{ context: ["/api"], target: "https://v2.example" }],
        },
        plugins: [createPlugin("v2")],
      };
      await fs.writeFile(configFile, "v2\n");
      await vi.waitFor(() => expect(events).toContain("ready:v2"));

      expect(controlled.events.slice(0, 3)).toEqual([
        "start:1",
        "close:1",
        "start:2",
      ]);
      expect(events.filter((event) => event === "ready:v1")).toHaveLength(1);
      expect(events.filter((event) => event === "ready:v2")).toHaveLength(1);
      expect(events.indexOf("settled:v1")).toBeGreaterThan(
        events.indexOf("abort:v1"),
      );
      expect(events.indexOf("dispose:v1")).toBeGreaterThan(
        events.indexOf("settled:v1"),
      );
      expect(events.indexOf("ready:v2")).toBeGreaterThan(
        events.indexOf("dispose:v1"),
      );

      await stopDev(run);
      expect(events).toContain("dispose:v2");
    } finally {
      if (controlled.active > 0) await stopDev(run).catch(() => {});
    }
  });

  it("keeps the CLI shortcut override disabled across revision preparation", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler();
    const cliShortcuts = vi.fn(() => [
      { key: "x", description: "must stay disabled" },
    ]);
    const run = dev(
      {
        dev: { cliShortcuts: true },
        plugins: [{ id: "disabled-shortcut", cliShortcuts }],
      },
      {
        cwd,
        bundler: controlled.adapter,
        cliShortcuts: false,
      },
    );

    await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));
    expect(controlled.starts[0]?.config.dev.cliShortcuts).toBe(false);
    expect(cliShortcuts).not.toHaveBeenCalled();
    await stopDev(run);
  });

  it("keeps active shortcuts after preparation failure and replaces them with the next session", async () => {
    const cwd = await createProject();
    const configFile = path.join(cwd, "dev-config.ts");
    await fs.writeFile(configFile, "v1\n");
    const controlled = createControlledBundler();
    const fakeStdin = installFakeTTYStdin();
    const events: string[] = [];
    let loads = 0;
    let failPreparation = false;
    const createPlugin = (label: "v1" | "v2" | "v3"): Plugin => ({
      id: "reload-shortcut",
      cliShortcuts() {
        events.push(`contribute:${label}`);
        return [
          {
            key: "t",
            description: `shortcut ${label}`,
            action() {
              events.push(`shortcut:${label}`);
            },
          },
        ];
      },
      setup() {
        events.push(`setup:${label}`);
        return {
          dispose() {
            events.push(`dispose:${label}`);
          },
        };
      },
    });
    let currentConfig: Config = { plugins: [createPlugin("v1")] };
    const run = dev(undefined, {
      cwd,
      bundler: controlled.adapter,
      reloadInitialConfig: true,
      loadConfig(_cwd, context) {
        loads += 1;
        context?.onDependency(configFile);
        if (failPreparation) throw new Error("simulated preparation failure");
        return currentConfig;
      },
    });

    try {
      await vi.waitFor(() => expect(events).toContain("contribute:v1"));
      fakeStdin.input.write("t\n");
      await vi.waitFor(() => expect(events).toContain("shortcut:v1"));

      failPreparation = true;
      await fs.writeFile(configFile, "invalid\n");
      await vi.waitFor(() => expect(loads).toBe(2));
      fakeStdin.input.write("t\n");
      await vi.waitFor(() => {
        expect(events.filter((event) => event === "shortcut:v1")).toHaveLength(
          2,
        );
      });
      expect(controlled.starts).toHaveLength(1);

      failPreparation = false;
      currentConfig = {
        dev: {
          proxy: [{ context: ["/api"], target: "https://v2.example" }],
        },
        plugins: [createPlugin("v2")],
      };
      await fs.writeFile(configFile, "v2\n");
      await vi.waitFor(() => expect(events).toContain("contribute:v2"));
      fakeStdin.input.write("t\n");
      await vi.waitFor(() => expect(events).toContain("shortcut:v2"));

      expect(controlled.events.slice(0, 3)).toEqual([
        "start:1",
        "close:1",
        "start:2",
      ]);
      expect(events.filter((event) => event === "contribute:v1")).toHaveLength(
        1,
      );
      expect(events.filter((event) => event === "contribute:v2")).toHaveLength(
        1,
      );

      currentConfig = {
        dev: {
          cliShortcuts: false,
          proxy: [{ context: ["/api"], target: "https://v3.example" }],
        },
        plugins: [createPlugin("v3")],
      };
      await fs.writeFile(configFile, "v3\n");
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(3));
      expect(events).not.toContain("contribute:v3");
      fakeStdin.input.write("t\n");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(events).not.toContain("shortcut:v3");
      await stopDev(run);
    } finally {
      if (controlled.active > 0) await stopDev(run).catch(() => {});
      fakeStdin.restore();
    }
  });

  it("delays replacement shortcut binding until a slow old action settles", async () => {
    const cwd = await createProject();
    const configFile = path.join(cwd, "dev-config.ts");
    await fs.writeFile(configFile, "v1\n");
    const controlled = createControlledBundler();
    const fakeStdin = installFakeTTYStdin();
    const initialDataListeners = fakeStdin.input.listenerCount("data");
    const events: string[] = [];
    let finishAction!: () => void;
    const slowAction = new Promise<void>((resolve) => {
      finishAction = resolve;
    });
    const createPlugin = (label: "v1" | "v2"): Plugin => ({
      id: "slow-shortcut",
      cliShortcuts() {
        events.push(`contribute:${label}`);
        return [
          {
            key: "s",
            description: label,
            action() {
              events.push(`shortcut:${label}`);
              return label === "v1" ? slowAction : undefined;
            },
          },
        ];
      },
      setup() {
        return {
          dispose() {
            events.push(`dispose:${label}`);
          },
        };
      },
    });
    let currentConfig: Config = { plugins: [createPlugin("v1")] };
    const run = dev(undefined, {
      cwd,
      bundler: controlled.adapter,
      reloadInitialConfig: true,
      loadConfig(_cwd, context) {
        context?.onDependency(configFile);
        return currentConfig;
      },
    });

    try {
      await vi.waitFor(() => expect(events).toContain("contribute:v1"));
      fakeStdin.input.write("s\n");
      await vi.waitFor(() => expect(events).toContain("shortcut:v1"));

      currentConfig = {
        dev: {
          proxy: [{ context: ["/api"], target: "https://v2.example" }],
        },
        plugins: [createPlugin("v2")],
      };
      await fs.writeFile(configFile, "v2\n");
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(2), {
        timeout: 3_000,
      });
      expect(events).toContain("dispose:v1");
      expect(events).not.toContain("contribute:v2");
      expect(fakeStdin.input.listenerCount("data")).toBe(initialDataListeners);

      finishAction();
      await vi.waitFor(() => expect(events).toContain("contribute:v2"));
      fakeStdin.input.write("s\n");
      await vi.waitFor(() => expect(events).toContain("shortcut:v2"));
      await stopDev(run);
    } finally {
      finishAction();
      if (controlled.active > 0) await stopDev(run).catch(() => {});
      fakeStdin.restore();
    }
  });

  it("binds replacement shortcuts without waiting for a stale contribution", async () => {
    const cwd = await createProject();
    const configFile = path.join(cwd, "dev-config.ts");
    await fs.writeFile(configFile, "v1\n");
    const controlled = createControlledBundler();
    const fakeStdin = installFakeTTYStdin();
    const initialDataListeners = fakeStdin.input.listenerCount("data");
    const events: string[] = [];
    const shortcutsFor = (label: "v1" | "v2"): readonly PluginCliShortcut[] => [
      {
        key: "t",
        description: label,
        action() {
          events.push(`shortcut:${label}`);
        },
      },
    ];
    let initialContributionReleased = false;
    let releaseInitialContribution!: () => void;
    const initialContribution = new Promise<readonly PluginCliShortcut[]>(
      (resolve) => {
        releaseInitialContribution = () => {
          if (initialContributionReleased) return;
          initialContributionReleased = true;
          events.push("resolve:v1");
          resolve(shortcutsFor("v1"));
        };
      },
    );
    const createPlugin = (
      label: "v1" | "v2",
    ): Plugin<Record<string, never>> => ({
      id: "pending-shortcut-contribution",
      cliShortcuts() {
        events.push(`contribute:${label}`);
        return label === "v1" ? initialContribution : shortcutsFor(label);
      },
    });
    let currentConfig: Config<Record<string, never>> = {
      plugins: [createPlugin("v1")],
    };
    const run = dev(undefined, {
      cwd,
      bundler: controlled.adapter,
      reloadInitialConfig: true,
      loadConfig(_cwd, context) {
        context?.onDependency(configFile);
        return currentConfig;
      },
    });

    try {
      await vi.waitFor(() => expect(events).toContain("contribute:v1"));
      expect(fakeStdin.input.listenerCount("data")).toBe(initialDataListeners);

      currentConfig = {
        dev: {
          proxy: [{ context: ["/api"], target: "https://v2.example" }],
        },
        plugins: [createPlugin("v2")],
      };
      await fs.writeFile(configFile, "v2\n");
      await vi.waitFor(() => {
        expect(controlled.starts).toHaveLength(2);
        expect(events).toContain("contribute:v2");
        expect(fakeStdin.input.listenerCount("data")).toBeGreaterThan(
          initialDataListeners,
        );
      });

      fakeStdin.input.write("t\n");
      await vi.waitFor(() => expect(events).toContain("shortcut:v2"));

      releaseInitialContribution();
      await initialContribution;
      await new Promise<void>((resolve) => setImmediate(resolve));
      fakeStdin.input.write("t\n");
      await vi.waitFor(() => {
        expect(events.filter((event) => event === "shortcut:v2")).toHaveLength(
          2,
        );
      });
      expect(events).not.toContain("shortcut:v1");
      await stopDev(run);
    } finally {
      releaseInitialContribution();
      if (controlled.active > 0) await stopDev(run).catch(() => {});
      fakeStdin.restore();
    }
  });

  it("does not let a stuck shortcut action block shutdown", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler();
    const fakeStdin = installFakeTTYStdin();
    const dispose = vi.fn();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const plugin: Plugin = {
      id: "stuck-shortcut",
      cliShortcuts() {
        return [
          {
            key: "p",
            description: "pending forever",
            action() {
              markStarted();
              return new Promise<void>(() => {});
            },
          },
        ];
      },
      setup() {
        return { dispose };
      },
    };
    const run = dev(
      { plugins: [plugin] },
      { cwd, bundler: controlled.adapter },
    );

    try {
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));
      await new Promise<void>((resolve) => setImmediate(resolve));
      fakeStdin.input.write("p\n");
      await started;
      await expect(
        Promise.race([
          stopDev(run),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error("stuck shortcut blocked shutdown")),
              2_000,
            ),
          ),
        ]),
      ).resolves.toBeUndefined();
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      if (controlled.active > 0) await stopDev(run).catch(() => {});
      fakeStdin.restore();
    }
  });

  it("accepts a SPA topology only after its marked browser entry is published", async () => {
    const cwd = await createProject({ page: true });
    const controlled = createControlledBundler();
    const bundler = {
      ...controlled.adapter,
      capabilities: {
        ...capabilities,
        dev: { clientMiddleware: false, spaPageChanges: true },
      },
    };
    const port = randomInt(10_000, 30_000);
    const run = dev(
      {
        routing: { mode: "spa" },
        dev: { port },
        server: { dev: { port: port + 1 } },
      },
      { cwd, bundler },
    );
    try {
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));
      const context = controlled.starts[0];
      if (!context) throw new Error("Missing dev context");
      const clientDir = path.join(cwd, context.plan.output.clientDir);
      await fs.mkdir(clientDir, { recursive: true });
      const entry = path.join(clientDir, "main.js");
      const html = () =>
        fs.readFile(path.join(clientDir, "index.html"), "utf8");
      const facts = {
        clientEntryAssets: { main: { js: ["main.js"], css: [] } },
      };
      await fs.writeFile(entry, "// previous compilation");
      await context.callbacks.onBuildFacts(facts, {
        isRebuild: false,
        clientOutputLocked: true,
      });
      const originalDocument = context.getSpaDocument?.();
      expect(originalDocument?.toString()).toBe(await html());
      const dir = path.join(cwd, "src/pages/extra");
      await fs.mkdir(dir);
      await fs.writeFile(
        path.join(dir, "page.tsx"),
        "export default function Extra(){return null}",
      );
      const source = () =>
        fs.readFile(path.join(cwd, ".ev/entries/main.ts"), "utf8");
      await expect.poll(source).toContain("evjs-page-revision-");
      await context.callbacks.onBuildFacts(facts, {
        isRebuild: true,
        clientOutputLocked: true,
      });
      expect(await html()).not.toContain('"/extra"');
      await fs.writeFile(entry, await source());
      await context.callbacks.onBuildFacts(facts, { isRebuild: true });
      expect(await html()).not.toContain('"/extra"');
      expect(context.getSpaDocument?.()?.toString()).not.toContain('"/extra"');
      await context.callbacks.onBuildFacts(facts, {
        isRebuild: true,
        clientOutputLocked: true,
      });
      expect(await html()).toContain('"/extra"');
      expect(context.getSpaDocument?.()?.toString()).toBe(await html());
      expect(originalDocument?.toString()).not.toContain('"/extra"');
      expect(controlled.starts).toHaveLength(1);
      await fs.writeFile(
        path.join(dir, "page.config.ts"),
        'export default { render: "ssr" };',
      );
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(2));
    } finally {
      await stopDev(run);
    }
  });

  it("publishes the replacement IR after closing the old controller and before starting the new one", async () => {
    const cwd = await createProject();
    const configFile = path.join(cwd, "dev-config.json");
    await fs.writeFile(configFile, "{}\n");
    const controlled = createControlledBundler({
      async beforeStart(context, index, events) {
        const snapshot = JSON.parse(
          await fs.readFile(
            path.join(cwd, ".ev/framework/build-plan.json"),
            "utf-8",
          ),
        ) as { plan: { buildId: string } };
        events.push(
          `published:${index}:${snapshot.plan.buildId === context.plan.buildId}`,
        );
      },
    });
    const run = dev(undefined, {
      cwd,
      bundler: controlled.adapter,
      loadConfig: createJsonConfigLoader(configFile),
      reloadInitialConfig: true,
    });
    let stopped = false;

    try {
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));
      await fs.writeFile(
        configFile,
        JSON.stringify({
          dev: {
            proxy: [{ context: ["/api"], target: "https://api.example.com" }],
          },
        }),
      );
      await vi.waitFor(() => expect(controlled.events).toContain("start:2"));

      const close = controlled.events.indexOf("close:1");
      const publish = controlled.events.indexOf("published:2:true");
      const start = controlled.events.indexOf("start:2");
      expect(close).toBeGreaterThanOrEqual(0);
      expect(publish).toBeGreaterThan(close);
      expect(start).toBeGreaterThan(publish);
      expect(controlled.maxActive).toBe(1);

      await stopDev(run);
      stopped = true;
    } finally {
      if (!stopped) await stopDev(run).catch(() => {});
    }
  });

  it("does not specialize an unconsumed package parse failure", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler();
    const original = await fs.readFile(path.join(cwd, "package.json"), "utf-8");
    const run = dev({}, { cwd, bundler: controlled.adapter });
    await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));

    await fs.writeFile(path.join(cwd, "package.json"), '{ "name": "broken"');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(controlled.starts).toHaveLength(1);
    expect(controlled.events).not.toContain("close:1");

    await fs.writeFile(path.join(cwd, "package.json"), original);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(controlled.starts).toHaveLength(1);
    expect(controlled.maxActive).toBe(1);

    await stopDev(run);
    expect(controlled.events).toContain("close:1");
  });

  it("waits for a real input change after any initial preparation failure", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler();
    const configFile = path.join(cwd, "dev-config.json");
    let loadCalls = 0;
    await fs.writeFile(configFile, '{ "dev":');
    const run = dev(undefined, {
      cwd,
      bundler: controlled.adapter,
      loadConfig: createJsonConfigLoader(configFile, () => {
        loadCalls += 1;
      }),
      reloadInitialConfig: true,
    });

    await vi.waitFor(() => expect(loadCalls).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(controlled.starts).toHaveLength(0);
    expect(loadCalls).toBe(1);

    await fs.writeFile(configFile, "{}\n");
    await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));
    await stopDev(run);
  });

  it("keeps the active session across a generic preparation failure", async () => {
    const cwd = await createProject();
    const configFile = path.join(cwd, "dev-config.json");
    let loadCalls = 0;
    await fs.writeFile(configFile, "{}\n");
    const controlled = createControlledBundler();
    const run = dev(undefined, {
      cwd,
      bundler: controlled.adapter,
      loadConfig: createJsonConfigLoader(configFile, () => {
        loadCalls += 1;
      }),
      reloadInitialConfig: true,
    });
    await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));

    await fs.writeFile(configFile, '{ "dev":');
    await vi.waitFor(() => expect(loadCalls).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(loadCalls).toBe(2);
    expect(controlled.starts).toHaveLength(1);
    expect(controlled.events).not.toContain("close:1");

    await fs.writeFile(configFile, "{}\n");
    await vi.waitFor(() => expect(loadCalls).toBe(3));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(controlled.starts).toHaveLength(1);

    await fs.writeFile(
      configFile,
      `${JSON.stringify({
        dev: {
          proxy: [{ context: ["/api"], target: "https://api.example.com" }],
        },
      })}\n`,
    );
    await vi.waitFor(() => expect(controlled.starts).toHaveLength(2));
    expect(controlled.events.slice(0, 3)).toEqual([
      "start:1",
      "close:1",
      "start:2",
    ]);
    expect(controlled.maxActive).toBe(1);
    await stopDev(run);
  });

  it("prepares changes to the configured route roots immediately, including after a config reload", async () => {
    const cwd = await createProject();
    let pageRoot = "app/pages";
    const nextRoot = "app/screens";
    for (const root of [pageRoot, nextRoot]) {
      await fs.mkdir(path.join(cwd, root, "nested"), { recursive: true });
      await fs.writeFile(
        path.join(cwd, root, "page.tsx"),
        "export default function Page() { return null; }",
      );
    }
    const watch = vi.spyOn(devWatch, "watchFiles").mockReturnValue(() => {});
    const controlled = createControlledBundler();
    const configFile = path.join(cwd, "ev.config.js");
    const run = dev(undefined, {
      cwd,
      bundler: controlled.adapter,
      loadConfig: () => ({
        application: { pageRoot, routes: [{ path: "/", page: "." }] },
      }),
    });
    try {
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));
      const immediate = vi.spyOn(globalThis, "setImmediate");
      const timer = vi.spyOn(globalThis, "setTimeout");
      function change(file: string) {
        const call = watch.mock.lastCall;
        if (!call || !("logicalTargets" in call[0])) {
          throw new Error("Missing supervisor watcher plan");
        }
        const [plan, notify] = call;
        expect(plan.logicalTargets).toContain(file);
        immediate.mockClear();
        timer.mockClear();
        notify(file);
      }
      change(path.join(cwd, pageRoot));
      expect(immediate).toHaveBeenCalledOnce();
      expect(timer).not.toHaveBeenCalled();

      pageRoot = nextRoot;
      change(configFile);
      expect(timer).toHaveBeenCalledOnce();
      expect(immediate).not.toHaveBeenCalled();
      change(path.join(cwd, "src/apis"));
      expect(immediate).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(2));

      change(path.join(cwd, nextRoot, "nested"));
      expect(immediate).toHaveBeenCalledOnce();
      change(path.join(cwd, nextRoot, "page.tsx"));
      expect(timer).toHaveBeenCalledOnce();
      expect(immediate).not.toHaveBeenCalled();
      change(path.join(cwd, "src/apis"));
      expect(immediate).not.toHaveBeenCalled();
    } finally {
      await stopDev(run);
    }
  });

  it("waits for a pending save before retrying a stale in-flight preparation", async () => {
    const cwd = await createProject({ page: true });
    const watch = vi.spyOn(devWatch, "watchFiles").mockReturnValue(() => {});
    const controlled = createControlledBundler();
    const config = { routing: { mode: "spa" as const } };
    const loadConfig = vi.fn(async () => config);
    const run = dev(undefined, {
      cwd,
      bundler: controlled.adapter,
      loadConfig,
    });
    const preparing = Promise.withResolvers<void>();
    const stale = Promise.withResolvers<typeof config>();
    try {
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));
      const notify = watch.mock.lastCall?.[1];
      if (!notify) throw new Error("Missing supervisor watcher");
      loadConfig.mockImplementationOnce(() => {
        preparing.resolve();
        return stale.promise;
      });
      notify(path.join(cwd, "src/pages"));
      await preparing.promise;
      notify(path.join(cwd, "src/apis"));
      await new Promise<void>((resolve) => setImmediate(resolve));

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      notify(path.join(cwd, "ev.config.js"));
      stale.reject(new Error("stale candidate"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(loadConfig).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(50);
      expect(loadConfig).toHaveBeenCalledTimes(3);
    } finally {
      stale.resolve(config);
      vi.useRealTimers();
      await stopDev(run);
    }
  });

  it("leaves ordinary Page implementation changes on the bundler HMR path", async () => {
    const cwd = await createProject({ page: true });
    const controlled = createControlledBundler();
    const config = { routing: { mode: "spa" } } as Config<
      Record<string, never>
    >;
    const run = dev(config, { cwd, bundler: controlled.adapter });
    await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));

    await fs.writeFile(
      path.join(cwd, "src/pages/page.tsx"),
      'export default function Page() { return <div className="changed" />; }\n',
    );
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(controlled.starts).toHaveLength(1);

    await fs.mkdir(path.join(cwd, "src/pages/details"), { recursive: true });
    await fs.writeFile(
      path.join(cwd, "src/pages/details/page.tsx"),
      "export default function Details() { return null; }\n",
    );
    await vi.waitFor(() => expect(controlled.starts).toHaveLength(2));
    expect(controlled.maxActive).toBe(1);
    await stopDev(run);
  });

  it("observes Session watch files while the bundler is starting", async () => {
    const cwd = await createProject();
    const watchFile = path.join(cwd, "plugin-state.txt");
    await fs.writeFile(watchFile, "old");

    let notifyFirstStartEntered!: () => void;
    const firstStartEntered = new Promise<void>((resolve) => {
      notifyFirstStartEntered = resolve;
    });
    let releaseFirstStart!: () => void;
    const firstStartGate = new Promise<void>((resolve) => {
      releaseFirstStart = resolve;
    });
    const controlled = createControlledBundler({
      async beforeStart(_context, index) {
        if (index !== 1) return;
        notifyFirstStartEntered();
        await firstStartGate;
      },
    });
    const observedValues: string[] = [];
    const plugin: Plugin<Record<string, never>> = {
      id: "startup-watch",
      async setup(context) {
        observedValues.push(await fs.readFile(watchFile, "utf-8"));
        context.addWatchFile(watchFile);
        return {};
      },
    };
    const run = dev(
      { plugins: [plugin] },
      { cwd, bundler: controlled.adapter },
    );
    let stopped = false;

    try {
      await firstStartEntered;
      await fs.writeFile(watchFile, "new");
      releaseFirstStart();

      await vi.waitFor(() => expect(controlled.starts).toHaveLength(2));
      expect(observedValues).toEqual(["old", "new"]);
      expect(controlled.events.slice(0, 3)).toEqual([
        "start:1",
        "close:1",
        "start:2",
      ]);
      expect(controlled.maxActive).toBe(1);
      await stopDev(run);
      stopped = true;
    } finally {
      releaseFirstStart();
      if (!stopped) await stopDev(run).catch(() => {});
    }
  });

  it("reconciles when a higher-priority source candidate appears", async () => {
    const cwd = await createProject({ page: true });
    const sourceDirectory = path.join(cwd, "src/lib");
    await fs.mkdir(sourceDirectory, { recursive: true });
    await fs.writeFile(
      path.join(cwd, "src/pages/page.tsx"),
      'import { action } from "@/lib/helper";\nvoid action;\nexport default function Page() { return null; }\n',
    );
    await fs.writeFile(
      path.join(sourceDirectory, "helper.js"),
      '"use server";\nexport async function action() {}\n',
    );
    const controlled = createControlledBundler();
    const config: Config<Record<string, never>> = {
      routing: { mode: "spa" },
      server: { dev: { port: await reserveClientDevMiddlewareUpstreamPort() } },
    };
    const run = dev(config, { cwd, bundler: controlled.adapter });
    await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));

    await fs.writeFile(
      path.join(sourceDirectory, "helper.ts"),
      "export async function action() {}\n",
    );

    await vi.waitFor(() => expect(controlled.starts).toHaveLength(2));
    expect(controlled.maxActive).toBe(1);
    await stopDev(run);
  });

  it("keeps the active session when a reloaded config requests new ports", async () => {
    const cwd = await createProject();
    const configFile = path.join(cwd, "dev-config.json");
    await fs.writeFile(configFile, JSON.stringify({ dev: { port: 4311 } }));
    const controlled = createControlledBundler();
    const run = dev(undefined, {
      cwd,
      bundler: controlled.adapter,
      loadConfig: createJsonConfigLoader(configFile),
      reloadInitialConfig: true,
    });
    await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));

    await fs.writeFile(configFile, JSON.stringify({ dev: { port: 4312 } }));
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(controlled.starts).toHaveLength(1);
    expect(controlled.events).not.toContain("close:1");
    await stopDev(run);
  });

  it("replans plugin discovery inputs and replaces only when IR or an opaque input changes", async () => {
    const cwd = await fs.realpath(await createProject({ page: true }));
    const sourceDir = path.join(cwd, "src/discovery");
    const controllerFile = path.join(sourceDir, "controller.ts");
    const opaqueFirstFile = path.join(sourceDir, "opaque-first.txt");
    const semanticFirstFile = path.join(sourceDir, "semantic-first.txt");
    const controllerSource = (name: string, label: string) =>
      `export const controller = "${name}";\n// ${label}\n`;
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(
      path.join(cwd, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { paths: { "@discovery/*": ["./src/discovery/*"] } },
      }),
    );
    await fs.writeFile(
      path.join(cwd, "src/pages/page.tsx"),
      'export const load = () => import("@discovery/controller");\nexport default function Page() { return null; }\n',
    );
    const initial = controllerSource("first", "initial");
    await fs.writeFile(controllerFile, initial);
    await fs.writeFile(opaqueFirstFile, "before");
    await fs.writeFile(semanticFirstFile, "before");
    await fs.writeFile(
      path.join(sourceDir, "runtime.ts"),
      "export function createReference(data: unknown) { return data; }\n",
    );
    const readSources: string[] = [];
    const plugin: Plugin = {
      id: "discovery-inputs",
      async emitIR(ctx) {
        ctx.addSemanticWatchFile?.(controllerFile);
        ctx.addWatchFile(opaqueFirstFile);
        ctx.addSemanticWatchFile?.(semanticFirstFile);
        const source = await fs.readFile(controllerFile, "utf-8");
        readSources.push(source);
        const declaration = source.split("\n", 1)[0];
        ctx.emit.moduleReference({
          id: "controller-reference",
          resource: controllerFile,
          references: [
            {
              id: "controller",
              factory: {
                module: "./src/discovery/runtime.ts",
                export: "createReference",
              },
              data: { declaration },
            },
          ],
          exports: [{ name: "controller", reference: "controller" }],
        });
        ctx.emit.module({
          id: "controller",
          scope: { kind: "application" },
          source: declaration,
        });
      },
    };
    const metadataPlugin: Plugin = {
      id: "metadata-inputs",
      dependencies: [plugin.id],
      emitIR(ctx) {
        ctx.addSemanticWatchFile?.(opaqueFirstFile);
        ctx.addWatchFile(semanticFirstFile);
      },
    };
    const controlled = createControlledBundler();
    const run = dev(
      { routing: { mode: "spa" }, plugins: [plugin, metadataPlugin] },
      { cwd, bundler: controlled.adapter },
    );
    try {
      await vi.waitFor(() => expect(controlled.active).toBe(1));
      expect(readSources).toContain(initial);

      const cosmetic = controllerSource("first", "edited comment");
      await fs.writeFile(controllerFile, cosmetic);
      await vi.waitFor(() => expect(readSources).toContain(cosmetic));
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(controlled.events).toEqual(["start:1"]);

      const changed = controllerSource("second", "edited comment");
      await fs.writeFile(controllerFile, changed);
      await vi.waitFor(() => expect(controlled.events).toContain("start:2"));
      expect(readSources).toContain(changed);
      expect(
        await fs.readFile(
          path.join(cwd, ".ev/plugins/discovery-inputs/controller.ts"),
          "utf-8",
        ),
      ).toContain('"second"');

      await fs.writeFile(opaqueFirstFile, "after");
      await vi.waitFor(() => expect(controlled.events).toContain("start:3"));
      await fs.writeFile(semanticFirstFile, "after");
      await vi.waitFor(() => expect(controlled.events).toContain("start:4"));
      expect(controlled.events).toEqual([
        "start:1",
        "close:1",
        "start:2",
        "close:2",
        "start:3",
        "close:3",
        "start:4",
      ]);
    } finally {
      await stopDev(run);
    }
  });

  it("fail-stops when the active bundler controller exits unexpectedly", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler();
    const run = dev({}, { cwd, bundler: controlled.adapter });
    const rejection = expect(run).rejects.toThrow("simulated bundler crash");
    await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));
    await new Promise<void>((resolve) => setImmediate(resolve));

    controlled.rejectDone[0]?.(new Error("simulated bundler crash"));
    await rejection;

    expect(controlled.starts).toHaveLength(1);
    expect(controlled.events).toEqual(["start:1", "close:1"]);
  });

  it("fail-stops public dev and reverses disposal when devServerReady rejects", async () => {
    const cwd = await createProject();
    const controlled = createControlledBundler();
    const events = controlled.events;
    const createPlugin = (
      label: "first" | "second",
      rejectReady = false,
    ): Plugin<Record<string, never>> => ({
      id: `ready-${label}`,
      setup() {
        events.push(`setup:${label}`);
        return {
          devServerReady() {
            events.push(`ready:${label}`);
            if (rejectReady) throw new Error("dev server ready failed");
          },
          dispose() {
            events.push(`dispose:${label}`);
          },
        };
      },
    });
    const run = dev(
      {
        plugins: [createPlugin("first"), createPlugin("second", true)],
      },
      { cwd, bundler: controlled.adapter },
    );

    try {
      await expect(run).rejects.toThrow("dev server ready failed");
      expect(events).toEqual([
        "setup:first",
        "setup:second",
        "start:1",
        "ready:first",
        "ready:second",
        "close:1",
        "dispose:second",
        "dispose:first",
      ]);
    } finally {
      if (controlled.active > 0) await stopDev(run).catch(() => {});
    }
  });

  it("discards a stale preparation and starts only the latest saved config", async () => {
    const cwd = await createProject();
    const configFile = path.join(cwd, "dev-config.json");
    const configSource = (target: string) =>
      JSON.stringify({
        dev: { proxy: [{ context: ["/api"], target }] },
      });
    await fs.writeFile(configFile, configSource("https://initial.example"));
    let loadCalls = 0;
    let markSecondLoadStarted!: () => void;
    const secondLoadStarted = new Promise<void>((resolve) => {
      markSecondLoadStarted = resolve;
    });
    let releaseSecondLoad!: () => void;
    const secondLoadGate = new Promise<void>((resolve) => {
      releaseSecondLoad = resolve;
    });
    const controlled = createControlledBundler();
    const loadConfig: NonNullable<
      DevOptions<Record<string, never>>["loadConfig"]
    > = async (_cwd, context) => {
      context?.onDependency(configFile);
      const source = await fs.readFile(configFile, "utf-8");
      loadCalls += 1;
      if (loadCalls === 2) {
        markSecondLoadStarted();
        await secondLoadGate;
      }
      return JSON.parse(source) as Config<Record<string, never>>;
    };
    const run = dev(undefined, {
      cwd,
      bundler: controlled.adapter,
      loadConfig,
      reloadInitialConfig: true,
    });
    let stopped = false;

    try {
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));
      await fs.writeFile(configFile, configSource("https://stale.example"));
      await secondLoadStarted;
      await fs.writeFile(configFile, configSource("https://latest.example"));
      releaseSecondLoad();

      await vi.waitFor(() => expect(controlled.starts).toHaveLength(2));
      expect(loadCalls).toBeGreaterThanOrEqual(3);
      expect(
        controlled.starts.map((context) => context.config.dev.proxy[0]?.target),
      ).toEqual(["https://initial.example", "https://latest.example"]);
      expect(controlled.events.slice(-2)).toEqual(["close:1", "start:2"]);

      await stopDev(run);
      stopped = true;
    } finally {
      releaseSecondLoad();
      if (!stopped) await stopDev(run).catch(() => {});
    }
  });

  it("isolates active session irState from discarded or failing candidate revisions", async () => {
    const cwd = await createProject({ page: true });
    const configFile = path.join(cwd, "dev-config.json");
    await fs.writeFile(
      configFile,
      JSON.stringify({
        routing: { mode: "spa" },
        dev: { proxy: [{ context: ["/api"], target: "https://v1.example" }] },
      }),
    );

    let emitGeneration = 0;
    let shouldFailCandidate = false;
    const activeStatesObserved: number[] = [];
    const statefulPlugin: Plugin = {
      id: "revision-stateful",
      emitIR(ctx) {
        emitGeneration += 1;
        ctx.emit.state({ generation: emitGeneration });
        if (shouldFailCandidate) {
          throw new Error("candidate emitIR failed");
        }
      },
      setup(ctx) {
        const state = ctx.irState as { generation: number } | undefined;
        activeStatesObserved.push(state?.generation ?? -1);
        return {
          beforeBuild() {
            activeStatesObserved.push(state?.generation ?? -1);
          },
        };
      },
    };

    const controlled = createControlledBundler();
    const loadConfig: NonNullable<
      DevOptions<Record<string, never>>["loadConfig"]
    > = async (_cwd, context) => {
      context?.onDependency(configFile);
      const parsed = JSON.parse(
        await fs.readFile(configFile, "utf-8"),
      ) as Config<Record<string, never>>;
      return {
        ...parsed,
        plugins: [statefulPlugin],
      };
    };

    const run = dev(undefined, {
      cwd,
      bundler: controlled.adapter,
      loadConfig,
      reloadInitialConfig: true,
    });
    let stopped = false;

    try {
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(1));
      expect(activeStatesObserved).toEqual([1]);

      // 1) Semantically unchanged Page edit (HMR path): candidate emitIR runs
      // (generation 2), but semanticFingerprint matches so active session stays
      // on generation 1.
      const beforeNoop = emitGeneration;
      await fs.writeFile(
        path.join(cwd, "src/pages/page.tsx"),
        "export default function Page() { return <div>hmr</div>; }\n",
      );
      await vi.waitFor(() =>
        expect(emitGeneration).toBeGreaterThan(beforeNoop),
      );
      expect(controlled.starts).toHaveLength(1);
      expect(activeStatesObserved).toEqual([1]);

      // 2) Failing candidate revision: emitIR runs (generation 3) and throws,
      // but the active session keeps generation 1 untouched.
      shouldFailCandidate = true;
      const beforeFail = emitGeneration;
      await fs.writeFile(
        configFile,
        JSON.stringify({
          routing: { mode: "spa" },
          dev: {
            proxy: [{ context: ["/api"], target: "https://broken.example" }],
          },
        }),
      );
      await vi.waitFor(() =>
        expect(emitGeneration).toBeGreaterThan(beforeFail),
      );
      expect(controlled.starts).toHaveLength(1);
      expect(activeStatesObserved).toEqual([1]);

      // 3) Real semantic config change: new session receives the winning generation.
      shouldFailCandidate = false;
      await fs.writeFile(
        configFile,
        JSON.stringify({
          routing: { mode: "spa" },
          dev: { proxy: [{ context: ["/api"], target: "https://v2.example" }] },
        }),
      );
      await vi.waitFor(() => expect(controlled.starts).toHaveLength(2));
      expect(activeStatesObserved).toEqual([1, emitGeneration]);

      await stopDev(run);
      stopped = true;
    } finally {
      if (!stopped) await stopDev(run).catch(() => {});
    }
  });
});
