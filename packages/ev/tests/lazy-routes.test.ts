import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareFrameworkBuild } from "../src/_internal/build/commands.js";
import { createPagesAppEntryMainSource } from "../src/_internal/build/generated-ir/sources/client-entry-source.js";
import { resolveConfig } from "../src/config/resolution.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

async function createTempSpaProject(
  files: Record<string, string>,
): Promise<string> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "evjs-lazy-routes-"));
  tempDirs.push(cwd);
  await fs.writeFile(
    path.join(cwd, "package.json"),
    JSON.stringify({ name: "lazy-routes-test", type: "module" }),
    "utf-8",
  );
  await fs.writeFile(
    path.join(cwd, "index.html"),
    '<!doctype html><html><body><div id="app"></div></body></html>',
    "utf-8",
  );
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = path.join(cwd, relativePath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, "utf-8");
  }
  return cwd;
}

describe("SPA routing.lazyRoutes", () => {
  it("resolves routing.lazyRoutes for SPA and rejects MPA or non-boolean values", () => {
    const spaDefault = resolveConfig({ routing: { mode: "spa" } });
    expect(spaDefault.routing?.lazyRoutes).toBeUndefined();

    const spaLazy = resolveConfig({
      routing: { mode: "spa", lazyRoutes: true },
    });
    expect(spaLazy.routing?.lazyRoutes).toBe(true);
    expect(
      resolveConfig({ routing: { mode: "spa", lazyRoutes: false } }).routing
        ?.lazyRoutes,
    ).toBe(false);

    expect(() =>
      resolveConfig({ routing: { mode: "mpa", lazyRoutes: true } }),
    ).toThrow(
      '[evjs] routing.lazyRoutes is only supported with routing.mode: "spa".',
    );

    expect(() =>
      resolveConfig({
        routing: { mode: "spa", lazyRoutes: "yes" as unknown as boolean },
      }),
    ).toThrow("[evjs] routing.lazyRoutes must be a boolean.");
  });

  it("emits dynamic import() lazyModule for page routes while keeping layouts and static boundaries intact", () => {
    const lines = createPagesAppEntryMainSource(
      {
        type: "pages-app",
        mount: "#app",
        lazyRoutes: true,
        rootModule: "./src/pages/layout.tsx",
        routes: [
          {
            id: "admin_layout",
            path: "/admin",
            kind: "layout",
            module: "./src/pages/admin/layout.tsx",
          },
          {
            id: "home",
            path: "/",
            kind: "page",
            module: "./src/pages/page.tsx",
          },
          {
            id: "admin_users",
            path: "/admin/users",
            parentId: "admin_layout",
            kind: "page",
            module: "./src/pages/admin/users/page.tsx",
            errorModule: "./src/pages/admin/users/error.tsx",
            notFoundModule: "./src/pages/admin/users/not-found.tsx",
          },
        ],
      },
      (file) => file,
    );
    const source = lines.join("\n");

    // Layouts stay eagerly imported; page routes become dynamic import() chunks.
    expect(source).toContain(
      'import * as rootModule from "./src/pages/layout.tsx";',
    );
    expect(source).toContain(
      'import * as routeModule0 from "./src/pages/admin/layout.tsx";',
    );
    expect(source).not.toContain(
      'import * as routeModule1 from "./src/pages/page.tsx";',
    );
    expect(source).not.toContain(
      'import * as routeModule2 from "./src/pages/admin/users/page.tsx";',
    );
    expect(source).toContain(
      'lazyModule: () => import("./src/pages/page.tsx")',
    );
    expect(source).toContain(
      'lazyModule: () => import("./src/pages/admin/users/page.tsx")',
    );
    // Error/NotFound boundary components remain wired statically on the route.
    expect(source).toContain(
      'import * as routeErrorModule2 from "./src/pages/admin/users/error.tsx";',
    );
    expect(source).toContain(
      "module: { errorComponent: routeErrorModule2.default ?? routeErrorModule2.errorComponent, notFoundComponent: routeNotFoundModule2.default ?? routeNotFoundModule2.notFoundComponent }",
    );
  });

  it("preserves static imports for an older BuildPlan without lazy metadata", () => {
    const source = createPagesAppEntryMainSource(
      {
        type: "pages-app",
        mount: "#app",
        routes: [
          {
            id: "home",
            path: "/",
            kind: "page",
            module: "./src/pages/page.tsx",
          },
        ],
      },
      (file) => file,
    ).join("\n");

    expect(source).toContain(
      'import * as routeModule0 from "./src/pages/page.tsx";',
    );
    expect(source).not.toContain("lazyModule:");
  });

  it("keeps routes with lazy: false eagerly imported even when lazyRoutes is enabled", () => {
    const source = createPagesAppEntryMainSource(
      {
        type: "pages-app",
        mount: "#app",
        lazyRoutes: true,
        routes: [
          {
            id: "home",
            path: "/",
            kind: "page",
            module: "./src/pages/page.tsx",
          },
          {
            id: "search",
            path: "/search",
            kind: "page",
            module: "./src/pages/search/page.tsx",
            lazy: false,
          },
        ],
      },
      (file) => file,
    ).join("\n");

    expect(source).toContain(
      'lazyModule: () => import("./src/pages/page.tsx")',
    );
    expect(source).toContain(
      'import * as routeModule1 from "./src/pages/search/page.tsx";',
    );
    expect(source).not.toContain(
      'lazyModule: () => import("./src/pages/search/page.tsx")',
    );
  });

  it.each([
    { count: 1, option: undefined, split: false },
    { count: 1, option: true, split: true },
    { count: 2, option: undefined, split: false },
    { count: 2, option: false, split: false },
  ])("applies the SPA split policy for $count page(s) and lazyRoutes=$option", async ({
    count,
    option,
    split,
  }) => {
    const pageSource = "export default function Page() { return null; }";
    const cwd = await createTempSpaProject({
      "src/pages/layout.tsx": pageSource,
      "src/pages/page.tsx": pageSource,
      ...(count > 1 ? { "src/pages/about/page.tsx": pageSource } : {}),
    });
    const prepared = await prepareFrameworkBuild(
      {
        routing: {
          mode: "spa",
          ...(option !== undefined ? { lazyRoutes: option } : {}),
        },
      },
      { cwd },
    );
    try {
      const main = await fs.readFile(
        path.join(cwd, ".ev/entries/main.ts"),
        "utf8",
      );
      expect(main.match(/lazyModule: \(\) => import\(/g) ?? []).toHaveLength(
        split ? count : 0,
      );
      expect(main).toMatch(/import \* as rootModule from ".*pages\/layout";/);
    } finally {
      await prepared.dispose();
    }
  });

  it("splits sizable static imports in production and keeps small pages, type imports, and server proxies in the entry", async () => {
    const text = "a".repeat(36 * 1024);
    const cwd = await createTempSpaProject({
      "src/data.ts": `export const value = "${text}";`,
      "node_modules/weights/package.json": JSON.stringify({
        sideEffects: false,
        exports: {
          "./large": "./data.cjs",
          "./unknown": { browser: "./data.cjs" },
        },
      }),
      "node_modules/weights/data.cjs": `throw new Error("Package must not run during planning"); exports.value="${text}";`,
      "src/pages/vendor/page.tsx":
        'import data from "weights/large"; export default function Vendor() { return data.value; }',
      "src/pages/browser/page.tsx":
        'import data from "weights/unknown"; export default function Browser() { return data.value; }',
      "src/pages/startup/page.tsx":
        'import "weights/large"; export default function Setup() { return null; }',
      "src/pages/register/page.tsx":
        'import { value } from "@/data"; globalThis.registered = true; export default function Register() { return value; }',
      "src/setup.ts": "export const value = globalThis.register();",
      "src/bridge.ts": 'export { value } from "./setup";',
      "src/pages/nested/page.tsx":
        'import { value } from "@/data"; import { value as setup } from "@/bridge"; export default function Nested() { return setup + value; }',
      "node_modules/unmarked/package.json": '{"main":"index.js"}',
      "node_modules/unmarked/index.js":
        'globalThis.register(); exports.value = "ready";',
      "src/pages/unknown/page.tsx":
        'import { value } from "@/data"; import startup from "unmarked"; export default function Unknown() { return startup.value + value; }',
      "src/server.ts": `"use server"; export async function get() { return "${text}"; }`,
      "src/pages/page.tsx":
        'import type { value } from "@/data"; export default function Home() { return null as typeof value | null; }',
      "src/pages/formula/page.tsx":
        'import { value } from "@/data"; export default function Formula() { return value; }',
      "src/pages/api/page.tsx":
        'import { get } from "@/server"; export default function Api() { return null; } export const loader = () => get();',
    });
    for (const mode of ["production", "development"] as const) {
      const prepared = await prepareFrameworkBuild(
        { routing: { mode: "spa" } },
        { cwd, mode },
      );
      try {
        const main = await fs.readFile(
          path.join(cwd, ".ev/entries/main.ts"),
          "utf8",
        );
        expect(main.match(/lazyModule: \(\) => import\(/g) ?? []).toHaveLength(
          mode === "production" ? 2 : 0,
        );
        if (mode === "production") {
          for (const id of ["formula", "vendor"]) {
            expect(main).toContain(
              `lazyModule: () => import("../../src/pages/${id}/page")`,
            );
          }
        }
      } finally {
        await prepared.dispose();
      }
    }
  });

  it("keeps synchronous and unknown route exports eager when all eligible pages are split", async () => {
    const cwd = await createTempSpaProject({
      "src/pages/page.tsx":
        "export default function HomePage() { return null; }",
      "src/pages/error-only/page.tsx": `
        export function errorComponent() { return null; }
        export function notFoundComponent() { return null; }
        export default function ErrorOnlyPage() { return null; }
      `,
      "src/pages/search/page.tsx": `
        export function validateSearch(search: Record<string, unknown>) {
          return { q: String(search.q ?? "") };
        }
        export default function SearchPage() { return null; }
      `,
      "src/pages/loading/page.tsx": `
        export function pendingComponent() { return null; }
        export default function LoadingPage() { return null; }
      `,
      "src/pages/destructured/page.tsx": `
        export const { validateSearch } = { validateSearch: (search: unknown) => search };
        export default function SettingsPage() { return null; }
      `,
      "src/pages/reexport/impl.tsx": `
        export function validateSearch(search: Record<string, unknown>) {
          return search;
        }
        export default function ReexportedPage() { return null; }
      `,
      "src/pages/reexport/page.tsx": `
        export * from "./impl";
        export { default } from "./impl";
      `,
    });

    const prepared = await prepareFrameworkBuild(
      {
        output: { client: "dist/client", server: "dist/server" },
        routing: { mode: "spa", lazyRoutes: true },
      },
      { cwd },
    );

    try {
      const entrySource = await fs.readFile(
        path.join(cwd, ".ev/entries/main.ts"),
        "utf-8",
      );

      // Pages without pre-beforeLoad exports remain dynamically split.
      expect(entrySource).toContain(
        'lazyModule: () => import("../../src/pages/page")',
      );
      expect(entrySource).toContain(
        'lazyModule: () => import("../../src/pages/error-only/page")',
      );

      // Pages with validateSearch, pendingComponent, or export * stay eager.
      expect(entrySource).toMatch(
        /import \* as routeModule\d+ from "\.\.\/\.\.\/src\/pages\/search\/page";/,
      );
      expect(entrySource).toMatch(
        /import \* as routeModule\d+ from "\.\.\/\.\.\/src\/pages\/loading\/page";/,
      );
      expect(entrySource).toMatch(
        /import \* as routeModule\d+ from "\.\.\/\.\.\/src\/pages\/reexport\/page";/,
      );
      expect(entrySource).not.toContain(
        'lazyModule: () => import("../../src/pages/search/page")',
      );
      expect(entrySource).not.toContain(
        'lazyModule: () => import("../../src/pages/loading/page")',
      );
      expect(entrySource).not.toContain(
        'lazyModule: () => import("../../src/pages/reexport/page")',
      );
      expect(entrySource).toMatch(
        /import \* as routeModule\d+ from "\.\.\/\.\.\/src\/pages\/destructured\/page";/,
      );
    } finally {
      await prepared.dispose();
    }
  });
});
