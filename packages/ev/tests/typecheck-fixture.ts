import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { execa } from "execa";
import { expect, onTestFinished } from "vitest";

const require = createRequire(import.meta.url);
const manifest = require.resolve("typescript/package.json");
const tsc = path.resolve(path.dirname(manifest), require(manifest).bin.tsc);

// Resolve workspace package exports as an application would, including the
// emitted declarations that are absent from source-only checks.
export async function createTypeCheckProject() {
  const root = path.resolve(import.meta.dirname, "../../../test-results");
  await fs.mkdir(root, { recursive: true });
  const cwd = await fs.mkdtemp(path.join(root, "ev-types-"));
  onTestFinished(() => fs.rm(cwd, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(cwd, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        jsx: "react-jsx",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        noEmit: true,
        types: ["node"],
      },
      include: ["ev.config.ts", "src"],
    }),
  );
  return cwd;
}

export async function expectFixtureToTypeCheck(cwd: string) {
  const { stderr } = await execa(
    process.execPath,
    [tsc, "--project", "tsconfig.json"],
    { cwd },
  );
  expect(stderr).toBe("");
}
