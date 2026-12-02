import { describe, expect, it } from "vitest";
import { createPagesAppEntryMainSource } from "../src/_internal/build/generated-ir/sources/client-entry-source.js";
import { resolveConfig } from "../src/config/resolution.js";

describe("SPA routing.lazyRoutes", () => {
  it("resolves routing.lazyRoutes for SPA and rejects MPA or non-boolean values", () => {
    const spaDefault = resolveConfig({ routing: { mode: "spa" } });
    expect(spaDefault.routing?.lazyRoutes).toBeUndefined();

    const spaLazy = resolveConfig({
      routing: { mode: "spa", lazyRoutes: true },
    });
    expect(spaLazy.routing?.lazyRoutes).toBe(true);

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

  it("preserves static eager imports when lazyRoutes is omitted or false", () => {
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
});
