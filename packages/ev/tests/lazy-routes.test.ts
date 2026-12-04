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
    ).toBe(spaDefault.routing?.lazyRoutes);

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
    undefined,
    false,
    true,
  ])("splits large SPA pages only with an explicit opt-in (lazyRoutes=%s)", async (lazyRoutes) => {
    const cwd = await createTempSpaProject({
      "src/pages/page.tsx": "export default function Home() { return null; }",
      "src/pages/feature/page.tsx": `export default function Feature() { return "${"x".repeat(40 * 1024)}"; }`,
    });
    for (const mode of ["development", "production"] as const) {
      const prepared = await prepareFrameworkBuild(
        {
          routing: {
            mode: "spa",
            ...(lazyRoutes === undefined ? {} : { lazyRoutes }),
          },
        },
        { cwd, mode },
      );
      try {
        const source = await fs.readFile(
          path.join(cwd, ".ev/entries/main.ts"),
          "utf8",
        );
        if (lazyRoutes) {
          expect(source).toContain(
            'lazyModule: () => import("../../src/pages/feature/page")',
          );
        } else {
          expect(source).toMatch(
            /import \* as routeModule\d+ from "\.\.\/\.\.\/src\/pages\/feature\/page";/,
          );
          expect(source).not.toContain("lazyModule:");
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
