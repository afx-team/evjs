import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { ConfigComplete } from "@utoo/pack";
import { describe, expect, it, vi } from "vitest";
import {
  createUtoopackClientDevConfig,
  startUtoopackServerProject,
} from "../src/adapter/development/server-project.js";

describe("Utoopack client and server Project separation", () => {
  it("preserves client-only configurations", () => {
    const config: ConfigComplete = {
      entry: [{ name: "main", import: "./client.ts" }],
    };
    expect(createUtoopackClientDevConfig(config, process.cwd())).toBe(config);
  });

  it("keeps client Server Function transforms and isolates all implicit server writes", () => {
    const cwd = process.cwd();
    const config: ConfigComplete = {
      entry: [{ name: "main", import: "./client.ts" }],
      cacheDirectory: ".cache/custom",
      output: { path: path.join(cwd, "dist/client") },
      server: {
        entry: [{ name: "server", import: "./server.ts" }],
        function: {
          clientProxy: "client-transport",
          serverRegister: "server-register",
        },
        externals: { dependency: "commonjs dependency" },
        resolve: { alias: { backend: "./backend.ts" } },
        output: { path: path.join(cwd, "dist/server"), filename: "[name].js" },
      },
    };
    const result = createUtoopackClientDevConfig(config, cwd);

    expect(result.entry).toBe(config.entry);
    expect(result.output).toBe(config.output);
    expect(result.server?.entry).toBeUndefined();
    expect(result.server?.function).toBe(config.server?.function);
    expect(result.server?.externals).toBe(config.server?.externals);
    expect(result.server?.resolve).toBe(config.server?.resolve);
    expect(result.cacheDirectory).toBe(path.join(".cache/custom", "client"));
    expect(result.server?.output?.path).not.toBe(config.server?.output?.path);
    expect(path.relative(cwd, result.server?.output?.path ?? "")).toMatch(
      /^\.turbopack[/\\]/,
    );
    expect(result.server?.output?.filename).toBe("[name].js");
    expect(config.server?.entry).toEqual([
      { name: "server", import: "./server.ts" },
    ]);
    expect(config.cacheDirectory).toBe(".cache/custom");
  });

  it("keeps private output relative to an application outside the host cwd", () => {
    const cwd = path.resolve(process.cwd(), "../other-application");
    const config: ConfigComplete = {
      entry: [{ name: "main", import: "./client.ts" }],
      server: { entry: "./server.ts", output: { path: "./dist/server" } },
    };
    const output = createUtoopackClientDevConfig(config, cwd).server?.output
      ?.path;
    expect(output).toBeDefined();
    expect(path.isAbsolute(output ?? "")).toBe(false);
    expect(path.resolve(cwd, output ?? "")).toBe(
      path.join(cwd, ".turbopack/evjs/development/client-server"),
    );
  });
});

it("shuts down the native server Project once with persistent caching disabled", async () => {
  const binding: typeof import("@utoo/pack/cjs/binding.js") = createRequire(
    import.meta.url,
  )("@utoo/pack/cjs/binding.js");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "evjs-server-close-"));
  const shutdown = vi.spyOn(binding, "projectShutdown");
  try {
    const project = await startUtoopackServerProject({
      cwd,
      config: { entry: [], persistentCaching: false },
      async onBuild() {},
      onError() {},
    });
    await Promise.all([project.close(), project.close()]);
    expect(shutdown).toHaveBeenCalledTimes(1);
  } finally {
    shutdown.mockRestore();
    await rm(cwd, { recursive: true, force: true });
  }
});
