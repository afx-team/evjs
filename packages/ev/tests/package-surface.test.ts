import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as serverRuntime from "@evjs/server";
import { describe, expect, expectTypeOf, it } from "vitest";
import * as buildTools from "../src/_internal/build/index.js";
import * as analyzeTools from "../src/_internal/build/operations/analyze.js";
import type * as legacyRouteTypes from "../src/_internal/generated/client/route-types.js";
import * as apiAuthoring from "../src/api/index.js";
import * as publicBuildTools from "../src/build-tools/index.js";
import * as evRoot from "../src/index.js";
import * as middlewareAuthoring from "../src/middleware/index.js";
import * as pluginAuthoring from "../src/plugin/index.js";
import type * as publicRouteTypes from "../src/route/index.js";
import * as serverContext from "../src/server-context/index.js";

const execFileAsync = promisify(execFile);

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const releaseDependencyScript = path.join(
  repoRoot,
  "scripts/sync-internal-dependency-versions.mjs",
);

const packageDistribution = {
  "@evjs/ev": { dir: "ev", role: "framework" },
  "@evjs/client": { dir: "client", role: "runtime" },
  "@evjs/server": { dir: "server", role: "runtime" },
  "@evjs/cli": { dir: "cli", role: "tooling" },
  "@evjs/create-app": { dir: "create-app", role: "tooling" },
  "@evjs/plugin-qiankun": { dir: "plugin-qiankun", role: "plugin" },
  "@evjs/bundler-utoopack": { dir: "bundler-utoopack", role: "adapter" },
  "@evjs/bundler-webpack": { dir: "bundler-webpack", role: "adapter" },
  "@evjs/shared": { dir: "shared", role: "contract" },
} as const;

const expectedPackageDirs = Object.values(packageDistribution)
  .map((pkg) => pkg.dir)
  .sort();
type PackageName = keyof typeof packageDistribution;
const expectedPackageNames = Object.keys(
  packageDistribution,
).sort() as PackageName[];

const frameworkEntryPackages = ["@evjs/ev"] as const;

const runtimeImplementationPackages = [
  "@evjs/client",
  "@evjs/server",
] as const satisfies readonly PackageName[];

const publicRuntimePackages = [
  ...frameworkEntryPackages,
  ...runtimeImplementationPackages,
  "@evjs/shared",
] as const satisfies readonly PackageName[];

const bundlerAdapterPackages = [
  "@evjs/bundler-utoopack",
  "@evjs/bundler-webpack",
] as const satisfies readonly PackageName[];

const expectedPublishedFiles = {
  "@evjs/ev": ["esm"],
  "@evjs/client": ["esm"],
  "@evjs/server": ["esm"],
  "@evjs/cli": ["bin", "dist"],
  "@evjs/create-app": ["bin", "dist", "templates"],
  "@evjs/plugin-qiankun": ["esm"],
  "@evjs/bundler-utoopack": ["esm"],
  "@evjs/bundler-webpack": ["esm"],
  "@evjs/shared": ["esm"],
} as const satisfies Record<PackageName, readonly string[]>;

const expectedCleanBuildOutput = {
  "@evjs/ev": "esm",
  "@evjs/client": "esm",
  "@evjs/server": "esm",
  "@evjs/cli": "dist",
  "@evjs/create-app": "dist",
  "@evjs/plugin-qiankun": "esm",
  "@evjs/bundler-utoopack": "esm",
  "@evjs/bundler-webpack": "esm",
  "@evjs/shared": "esm",
} as const satisfies Record<PackageName, string>;

const expectedPrimaryPackageExports = {
  "@evjs/ev": {
    types: "./esm/index.d.ts",
    browser: "./esm/browser.js",
    import: "./esm/index.js",
    default: "./esm/index.js",
  },
  "@evjs/client": {
    types: "./esm/index.d.ts",
    import: "./esm/index.js",
    default: "./esm/index.js",
  },
  "@evjs/server": {
    types: "./esm/index.d.ts",
    import: "./esm/index.js",
    default: "./esm/index.js",
  },
  "@evjs/cli": {
    types: "./dist/index.d.ts",
    import: "./dist/index.js",
  },
  "@evjs/create-app": {
    types: "./dist/index.d.ts",
    import: "./dist/index.js",
    default: "./dist/index.js",
  },
  "@evjs/plugin-qiankun": {
    types: "./esm/index.d.ts",
    import: "./esm/index.js",
    default: "./esm/index.js",
  },
  "@evjs/bundler-utoopack": {
    types: "./esm/index.d.ts",
    import: "./esm/index.js",
    default: "./esm/index.js",
  },
  "@evjs/bundler-webpack": {
    types: "./esm/index.d.ts",
    import: "./esm/index.js",
    default: "./esm/index.js",
  },
  "@evjs/shared": {
    types: "./esm/index.d.ts",
    import: "./esm/index.js",
    default: "./esm/index.js",
  },
} as const satisfies Record<PackageName, Record<string, string>>;

const expectedInternalRuntimeDependencies = {
  "@evjs/ev": ["@evjs/client", "@evjs/server", "@evjs/shared"],
  "@evjs/client": ["@evjs/shared"],
  "@evjs/server": ["@evjs/shared"],
  "@evjs/cli": ["@evjs/bundler-utoopack", "@evjs/ev"],
  "@evjs/create-app": [],
  "@evjs/plugin-qiankun": ["@evjs/ev"],
  "@evjs/bundler-utoopack": ["@evjs/ev", "@evjs/shared"],
  "@evjs/bundler-webpack": ["@evjs/ev", "@evjs/shared"],
  "@evjs/shared": [],
} as const satisfies Record<PackageName, readonly string[]>;

const allowedExamplePackageDependencies = new Set([
  "@evjs/ev",
  "@evjs/cli",
  "@evjs/plugin-qiankun",
  "@evjs/bundler-utoopack",
  "@evjs/bundler-webpack",
]);

const allowedDocumentationImportPackages = new Set([
  "@evjs/client",
  "@evjs/ev",
  "@evjs/server",
  "@evjs/cli",
  "@evjs/plugin-qiankun",
  "@evjs/bundler-utoopack",
  "@evjs/bundler-webpack",
]);

const allowedSampleBundlerDependencies = {
  "@evjs/bundler-utoopack": [
    "examples/plugin-authoring",
    "packages/create-app/templates/plugin-authoring",
  ],
  "@evjs/bundler-webpack": [
    "examples/deployment-adapters",
    "examples/render-modes",
    "examples/ssg",
  ],
} as const satisfies Record<string, readonly string[]>;

const forbiddenCoreBundlerPackages = [
  "@utoo/pack",
  "webpack",
  "webpack-dev-server",
] as const;

const generatedFrameworkArtifacts = [
  ".ev",
  ".evjs",
  ".turbopack",
  "route-types.d.ts",
  "plugin-types.d.ts",
] as const;

const forbiddenPackageNames = [
  "@evjs/build-tools",
  "@evjs/manifest",
  "@evjs/router",
  "@evjs/router-tanstack",
];

const forbiddenBuildToolsLoadTimeImports = [
  "react",
  "react-dom",
  "react-server-dom-webpack",
  "@evjs/client",
  "@evjs/server/react",
  "@evjs/server/node",
  "@evjs/server/fetch",
] as const;

const forbiddenPluginAuthoringAliases = [
  "BuildOutputContext",
  "BuildStartContext",
  "BundlerCtx",
  "ClientManifest",
  "ContributionContext",
  "DefinedPluginConfigContext",
  "DefinedPluginContributionContext",
  "DefinedPluginFactory",
  "DefinedPluginInstance",
  "DefinedPluginPageContributionContext",
  "EvBuildResult",
  "EvBundlerCtx",
  "EvDocument",
  "EvHtmlDocument",
  "EvPlugin",
  "EvPluginConfigContext",
  "EvPluginContext",
  "EvPluginHooks",
  "FrameworkAppView",
  "FrameworkIRView",
  "HtmlTransformContext",
  "ManifestAssets",
  "PageManifestEntry",
  "PluginConfigContext",
  "PluginConfigContract",
  "PluginConfigHookInput",
  "PluginConfigOptions",
  "PluginContext",
  "PluginSettingContext",
  "RouteEntry",
  "ServerManifest",
  "pluginConfig",
] as const;

const forbiddenPluginAuthoringFields = [
  "buildEnd",
  "buildOutput",
  "buildStart",
  "bundlerConfig",
  "contributions",
] as const;

const expectedBuildToolsRuntimeExports = [
  "CLIENT_TARGET_MINIMUM",
  "GENERATED_IR_DIR",
  "GENERATED_IR_MANIFEST",
  "SERVER_FUNCTION_TRANSFORM_RUNTIME",
  "analyzePageComponentExports",
  "applyHtmlTagContributions",
  "applyPluginSettings",
  "assertBundlerEmittedFiles",
  "assertBundlerServerJavaScriptInventory",
  "assertPortableRelativeArtifactPath",
  "assertPortableRelativeBrowserArtifactPath",
  "assertSafeBuildOutputPaths",
  "assertSafeBuildOwnedOutputPath",
  "assertSafeBundlerCleanOutputPath",
  "build",
  "buildHtml",
  "canonicalPortableArtifactPathKey",
  "cloneEntryAssetGroups",
  "collectPluginSettingsRegistry",
  "createBuildPlan",
  "createClientBrowserslistTarget",
  "createCoreGraph",
  "createPluginConfigView",
  "createPluginSettingsResolutionSession",
  "detectUseClient",
  "dev",
  "diffBuildPlan",
  "discoverPageRoutes",
  "discoverServerConventions",
  "discoverServerRoutes",
  "extractRscReferences",
  "extractServerFunctionExports",
  "generateHtml",
  "generatePageRouteTypes",
  "generatePluginTypes",
  "includeAdapterStatsFile",
  "inspectFrameworkBuild",
  "isJavaScriptStatsAsset",
  "loadConfigFile",
  "materializeFrameworkIR",
  "normalizeStatsAssetName",
  "portableArtifactPathsConflict",
  "preflightBundlerDev",
  "prepareFrameworkBuild",
  "prepareFrameworkIR",
  "publishFrameworkIR",
  "readBundlerEmittedFiles",
  "readBundlerEntrypointAssets",
  "readStatsAssetName",
  "removeOwnedOutputFile",
  "reserveClientDevMiddlewareUpstreamPort",
  "resolveBuildOutputPaths",
  "resolveBundlerClientEntryAssets",
  "resolveBundlerServerEntryAssets",
  "resolveClientDevMiddlewareTlsCredentials",
  "resolveHttpOperationPath",
  "resolvePluginSettingsState",
  "runConfigureHooks",
  "startClientDevMiddlewareServer",
  "syncPluginTypes",
  "transformRscClientFile",
  "transformServerFile",
  "validateHtmlTemplate",
  "writeOwnedOutputFile",
] as const;

const privateBuildToolsRuntimeExports = [
  "detectUseServer",
  "formatModuleExportName",
  "hashServerFunction",
  "makeFnId",
  "makeModuleId",
  "parseModuleRef",
  "removeOwnedOutputFileSync",
] as const;

const expectedServerSubpathExports = [
  ".",
  "./app",
  "./fetch",
  "./framework",
  "./node",
  "./react",
] as const;

const forbiddenServerSubpathExports = [
  "./context",
  "./ecma",
  "./functions",
  "./register",
  "./middleware",
  "./routes",
] as const;

const expectedPackageExportSubpaths = {
  "@evjs/ev": [
    ".",
    "./_internal/build",
    "./_internal/build/analyze",
    "./_internal/client",
    "./_internal/client/api",
    "./_internal/client/api-transport",
    "./_internal/client/polyfill",
    "./_internal/client/react-page",
    "./_internal/client/route-types",
    "./_internal/client/rsc-page-context",
    "./_internal/client/rsc-runtime",
    "./_internal/client/server-functions",
    "./_internal/server",
    "./_internal/server/fetch",
    "./_internal/server/node",
    "./_internal/server/react",
    "./api",
    "./build-tools",
    "./config",
    "./deployment",
    "./middleware",
    "./navigation",
    "./plugin",
    "./query",
    "./route",
    "./server-context",
    "./transport",
  ],
  "@evjs/client": [
    ".",
    "./http-api",
    "./transport",
    "./internal",
    "./internal/http-api",
    "./internal/page-context",
    "./internal/react-page",
    "./internal/rsc-page-context",
    "./internal/rsc-runtime",
  ],
  "@evjs/server": expectedServerSubpathExports,
  "@evjs/cli": ["."],
  "@evjs/create-app": ["."],
  "@evjs/plugin-qiankun": [".", "./runtime"],
  "@evjs/bundler-utoopack": [".", "./_internal/analyze"],
  "@evjs/bundler-webpack": ["."],
  "@evjs/shared": [".", "./_internal/static-json", "./manifest"],
} as const satisfies Record<PackageName, readonly string[]>;

describe("workspace package surface", () => {
  it("keeps the distributed evjs package set intentional", async () => {
    const packageDirs = await listPackageDirs();
    expect(packageDirs).toEqual(expectedPackageDirs);

    const packageNames = await Promise.all(packageDirs.map(readPackageName));
    expect(packageNames.sort()).toEqual(expectedPackageNames);
    expect(packageNames).not.toEqual(
      expect.arrayContaining(forbiddenPackageNames),
    );
  });

  it("keeps published package manifests ESM-only and narrow", async () => {
    for (const packageName of expectedPackageNames) {
      const packageJson = await readPackageJsonByName(packageName);
      expect(packageJson.type).toBe("module");
      expect(packageJson.private).not.toBe(true);
      expect(packageJson.license).toBe("MIT");
      expect(packageJson.publishConfig?.access).toBe("public");
      expect([...(packageJson.files ?? [])].sort()).toEqual(
        [...expectedPublishedFiles[packageName]].sort(),
      );
      expect(Object.keys(packageJson.exports ?? {}).sort()).toEqual(
        [...expectedPackageExportSubpaths[packageName]].sort(),
      );
      expect(packageJson.exports?.["."]).toEqual(
        expectedPrimaryPackageExports[packageName],
      );
      expect(packageJson.types).toBe(
        expectedPrimaryPackageExports[packageName].types,
      );
    }
  });

  it("cleans compiled package output before rebuilding", async () => {
    for (const packageName of expectedPackageNames) {
      const packageJson = await readPackageJsonByName(packageName);
      expect(packageJson.scripts?.build).toContain(
        `rm -rf ${expectedCleanBuildOutput[packageName]} &&`,
      );
    }
  });

  it("keeps internal runtime package dependencies explicit and workspace-local", async () => {
    for (const packageName of expectedPackageNames) {
      const packageJson = await readPackageJsonByName(packageName);
      const internalDependencies = evjsRuntimeDependencyNames(packageJson);

      expect(internalDependencies).toEqual(
        [...expectedInternalRuntimeDependencies[packageName]].sort(),
      );

      for (const dependencyName of internalDependencies) {
        expect(packageJson.dependencies?.[dependencyName]).toBe("*");
      }
    }
  });

  it("rewrites internal package dependency versions before publishing", async () => {
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "evjs-release-deps-"),
    );

    try {
      await fs.mkdir(path.join(tempRoot, "packages"), { recursive: true });

      for (const packageName of expectedPackageNames) {
        const packageDir = path.join(
          tempRoot,
          "packages",
          packageDistribution[packageName].dir,
        );
        const dependencies = Object.fromEntries(
          expectedInternalRuntimeDependencies[packageName].map(
            (dependencyName) => [dependencyName, "*"],
          ),
        );

        await fs.mkdir(packageDir, { recursive: true });
        await fs.writeFile(
          path.join(packageDir, "package.json"),
          `${JSON.stringify(
            {
              name: packageName,
              version: "1.2.3",
              ...(Object.keys(dependencies).length > 0 ? { dependencies } : {}),
            },
            null,
            2,
          )}\n`,
        );
      }

      await execFileAsync(process.execPath, [
        releaseDependencyScript,
        "--root",
        tempRoot,
        "--version",
        "1.2.3",
      ]);

      for (const packageName of expectedPackageNames) {
        const packageJson = JSON.parse(
          await fs.readFile(
            path.join(
              tempRoot,
              "packages",
              packageDistribution[packageName].dir,
              "package.json",
            ),
            "utf-8",
          ),
        ) as PackageJson;

        for (const dependencyName of expectedInternalRuntimeDependencies[
          packageName
        ]) {
          expect(packageJson.dependencies?.[dependencyName]).toBe("1.2.3");
        }
      }
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps application-facing packages free of tooling dependencies", async () => {
    for (const packageName of frameworkEntryPackages) {
      expect(packageDistribution[packageName].role).toBe("framework");
    }
    for (const packageName of runtimeImplementationPackages) {
      expect(packageDistribution[packageName].role).toBe("runtime");
    }

    for (const packageName of publicRuntimePackages) {
      const packageJson = await readPackageJsonByName(packageName);
      expect(runtimeDependencyNames(packageJson)).not.toEqual(
        expect.arrayContaining([
          "@evjs/cli",
          "@evjs/create-app",
          "@evjs/bundler-utoopack",
          "@evjs/bundler-webpack",
        ]),
      );
    }
  });

  it("keeps @evjs/ev root focused while publishing curated framework subpaths", async () => {
    const evPackageJson = await readPackageJson("ev");
    const exportedSubpaths = Object.keys(evPackageJson.exports ?? {}).sort();

    expect(exportedSubpaths).toEqual(expectedPackageExportSubpaths["@evjs/ev"]);
    expect(evPackageJson.exports?.["."]).toEqual(
      expectedPrimaryPackageExports["@evjs/ev"],
    );
    expect(Object.keys(evRoot).sort()).toEqual([
      "ApiError",
      "api",
      "defineConfig",
      "definePageConfig",
    ]);
    expect(evPackageJson.exports?.["./api"]).toEqual({
      types: "./esm/api/index.d.ts",
      import: "./esm/api/index.js",
      default: "./esm/api/index.js",
    });
    expect(evPackageJson.exports?.["./middleware"]).toEqual({
      types: "./esm/middleware/index.d.ts",
      import: "./esm/middleware/index.js",
      default: "./esm/middleware/index.js",
    });
    expect(evPackageJson.exports?.["./route"]).toEqual({
      types: "./esm/route/index.d.ts",
      import: "./esm/route/index.js",
      default: "./esm/route/index.js",
    });
    expect(evPackageJson.exports?.["./navigation"]).toEqual({
      types: "./esm/navigation/index.d.ts",
      import: "./esm/navigation/index.js",
      default: "./esm/navigation/index.js",
    });
    expect(evPackageJson.exports?.["./query"]).toEqual({
      types: "./esm/query/index.d.ts",
      import: "./esm/query/index.js",
      default: "./esm/query/index.js",
    });
    expect(evPackageJson.exports?.["./server-context"]).toEqual({
      types: "./esm/server-context/index.d.ts",
      import: "./esm/server-context/index.js",
      default: "./esm/server-context/index.js",
    });
    expect(evPackageJson.exports?.["./build-tools"]).toEqual({
      types: "./esm/build-tools/index.d.ts",
      import: "./esm/build-tools/index.js",
      default: "./esm/build-tools/index.js",
    });
    expect(evPackageJson.exports?.["./_internal/server"]).toEqual({
      types: "./esm/_internal/generated/server/index.d.ts",
      import: "./esm/_internal/generated/server/index.js",
      default: "./esm/_internal/generated/server/index.js",
    });
    expect(exportedSubpaths).not.toEqual(
      expect.arrayContaining([
        "./client",
        "./client/internal",
        "./client/internal/page-context",
        "./client/internal/react-page",
        "./client/internal/route-types",
        "./client/internal/rsc-page-context",
        "./client/internal/rsc-runtime",
        "./server",
        "./server/fetch",
        "./server/node",
        "./server/react",
        "./server/register",
        "./page",
        "./request",
        "./internal/client",
        "./internal/server",
      ]),
    );
    expect(evjsRuntimeDependencyNames(evPackageJson)).toEqual([
      "@evjs/client",
      "@evjs/server",
      "@evjs/shared",
    ]);
  });

  it("keeps plugin authoring types on one canonical public vocabulary", async () => {
    expect(Object.keys(pluginAuthoring).sort()).toEqual([
      "definePlugin",
      "pluginOptions",
    ]);

    const pluginSource = (
      await Promise.all(
        ["contracts.ts", "definition.ts"].map((file) =>
          fs.readFile(
            path.join(repoRoot, "packages/ev/src/plugin", file),
            "utf-8",
          ),
        ),
      )
    ).join("\n");

    expect(pluginSource).not.toContain("BundlerAgnostic");
    expect(pluginSource).not.toContain("AnyPluginConfigContract");

    for (const alias of forbiddenPluginAuthoringAliases) {
      expect(pluginSource).not.toMatch(
        new RegExp(`\\b(?:class|const|function|interface|type)\\s+${alias}\\b`),
      );
    }
    for (const field of forbiddenPluginAuthoringFields) {
      expect(pluginSource).not.toMatch(new RegExp(`\\b${field}\\??\\s*:`));
    }
    expect(pluginSource).not.toMatch(
      /\b(?:readonly\s+)?config\?:\s*(?:Defined)?PluginConfigureHook\b/,
    );
  });

  it("keeps default bundler ownership in the CLI package", async () => {
    const consumers = await packagesWithRuntimeDependency(
      "@evjs/bundler-utoopack",
    );
    expect(consumers).toEqual(["@evjs/cli"]);

    const webpackConsumers = await packagesWithRuntimeDependency(
      "@evjs/bundler-webpack",
    );
    expect(webpackConsumers).toEqual([]);
  });

  it("keeps bundler adapters on framework APIs and shared manifest contracts", async () => {
    for (const packageName of bundlerAdapterPackages) {
      const packageJson = await readPackageJsonByName(packageName);
      const declaredEvjsPackages = [...allDependencyNames(packageJson)]
        .filter((dependencyName) => dependencyName.startsWith("@evjs/"))
        .sort();

      expect(declaredEvjsPackages).toEqual(["@evjs/ev", "@evjs/shared"]);
    }
  });

  it("keeps bundler manifest ownership on @evjs/shared/manifest", async () => {
    for (const packageName of bundlerAdapterPackages) {
      const sourceDir = path.join(
        repoRoot,
        "packages",
        packageDistribution[packageName].dir,
        "src",
      );
      const imports = (
        await Promise.all(
          (
            await listSourceFiles(sourceDir)
          ).map(async (sourceFile) =>
            parseEvjsImportSpecifiers(await fs.readFile(sourceFile, "utf-8")),
          ),
        )
      ).flat();

      expect(imports).toContain("@evjs/shared/manifest");
      expect(imports).not.toContain("@evjs/ev/_internal/manifest");
    }
  });

  it("keeps plugin packages off generated-only framework internals", async () => {
    const violations: string[] = [];

    for (const packageName of expectedPackageNames) {
      if (packageDistribution[packageName].role !== "plugin") continue;
      const packageDir = path.join(
        repoRoot,
        "packages",
        packageDistribution[packageName].dir,
        "src",
      );

      for (const sourceFile of await listSourceFiles(packageDir)) {
        const relativeFile = path.relative(repoRoot, sourceFile);
        const source = await fs.readFile(sourceFile, "utf-8");
        for (const importSpecifier of parseEvjsImportSpecifiers(source)) {
          if (importSpecifier.startsWith("@evjs/ev/_internal")) {
            violations.push(
              `${relativeFile} imports generated-only ${importSpecifier}`,
            );
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps @evjs/ev independent of bundler implementations", async () => {
    const evPackageJson = await readPackageJson("ev");
    const declaredDependencies = allDependencyNames(evPackageJson);
    const violations: string[] = [];

    for (const packageName of forbiddenCoreBundlerPackages) {
      if (declaredDependencies.has(packageName)) {
        violations.push(`packages/ev/package.json declares ${packageName}`);
      }
    }

    for (const sourceFile of await listSourceFiles(
      path.join(repoRoot, "packages/ev/src"),
    )) {
      const relativeFile = path.relative(repoRoot, sourceFile);
      const source = await fs.readFile(sourceFile, "utf-8");

      for (const packageName of forbiddenCoreBundlerPackages) {
        const packageLiteral = new RegExp(
          `["']${escapeRegExp(packageName)}["']`,
        );
        if (packageLiteral.test(source)) {
          violations.push(`${relativeFile} references ${packageName}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps @evjs/ev/_internal/build limited to bundler and CLI tooling APIs", () => {
    const runtimeExports = Object.keys(buildTools).sort();

    expect(runtimeExports).toEqual([...expectedBuildToolsRuntimeExports]);
    expect(runtimeExports).not.toEqual(
      expect.arrayContaining([...privateBuildToolsRuntimeExports]),
    );
  });

  it("exposes bundle analysis through its own narrow CLI subpath", async () => {
    const evPackageJson = await readPackageJson("ev");
    expect(evPackageJson.exports?.["./_internal/build/analyze"]).toEqual({
      types: "./esm/_internal/build/operations/analyze.d.ts",
      import: "./esm/_internal/build/operations/analyze.js",
      default: "./esm/_internal/build/operations/analyze.js",
    });
    expect(Object.keys(analyzeTools)).toEqual(["analyzeFrameworkBuild"]);
  });

  it("retains the deprecated @evjs/ev/_internal/client/route-types compat shim for pre-0.3.36 route-types.d.ts", async () => {
    const evPackageJson = await readPackageJson("ev");
    expect(evPackageJson.exports?.["./_internal/client/route-types"]).toEqual({
      types: "./esm/_internal/generated/client/route-types.d.ts",
      import: "./esm/_internal/generated/client/route-types.js",
      default: "./esm/_internal/generated/client/route-types.js",
    });
    expectTypeOf<
      legacyRouteTypes.CreatePageRouteRegister<Record<string, never>>
    >().toEqualTypeOf<
      publicRouteTypes.CreatePageRouteRegister<Record<string, never>>
    >();
  });

  it("keeps internal build implementations grouped by capability", async () => {
    const buildRoot = path.join(repoRoot, "packages/ev/src/_internal/build");
    const entries = await fs.readdir(buildRoot, { withFileTypes: true });
    const rootFiles = entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
    const domainDirectories = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    expect(rootFiles).toEqual([
      "commands.ts",
      "index.ts",
      "types.ts",
      "utils.ts",
    ]);
    expect(domainDirectories).toEqual([
      "analysis",
      "bundler",
      "config-loading",
      "conventions",
      "dev",
      "discovery",
      "generated-ir",
      "graph",
      "operations",
      "output",
      "plan",
      "plugins",
      "transforms",
      "typegen",
    ]);

    const commandFacade = await fs.readFile(
      path.join(buildRoot, "commands.ts"),
      "utf-8",
    );
    expect(commandFacade).toContain('from "./operations/commands.js"');
    expect(commandFacade).not.toContain("function ");

    for (const domain of ["graph", "plan", "transforms"]) {
      const files = await fs.readdir(path.join(buildRoot, domain));
      expect(files).toContain("index.ts");
      expect(files).toContain("types.ts");
      const facade = await fs.readFile(
        path.join(buildRoot, domain, "index.ts"),
        "utf-8",
      );
      expect(facade).not.toContain("function ");
    }
  });

  it("keeps repository package entries as domain façades", async () => {
    const sourceRootFiles = {
      "bundler-utoopack": ["index.ts"],
      "bundler-webpack": ["index.ts"],
      cli: ["cli.ts", "index.ts"],
      client: ["index.ts", "internal.ts", "react-server-dom-webpack.d.ts"],
      "create-app": ["index.ts"],
      ev: ["browser.ts", "index.ts"],
      "plugin-qiankun": ["index.ts", "runtime.ts"],
      server: ["index.ts"],
      shared: ["index.ts"],
    } as const;

    for (const [packageName, expectedFiles] of Object.entries(
      sourceRootFiles,
    )) {
      const entries = await fs.readdir(
        path.join(repoRoot, "packages", packageName, "src"),
        { withFileTypes: true },
      );
      expect(
        entries
          .filter((entry) => entry.isFile())
          .map((entry) => entry.name)
          .sort(),
      ).toEqual([...expectedFiles].sort());
    }

    const facadeFiles = [
      "packages/bundler-utoopack/src/index.ts",
      "packages/bundler-utoopack/src/adapter/index.ts",
      "packages/bundler-webpack/src/index.ts",
      "packages/bundler-webpack/src/adapter/index.ts",
      "packages/cli/src/cli.ts",
      "packages/cli/src/index.ts",
      "packages/client/src/index.ts",
      "packages/client/src/internal.ts",
      "packages/create-app/src/index.ts",
      "packages/ev/src/index.ts",
      "packages/ev/src/api/index.ts",
      "packages/ev/src/config/index.ts",
      "packages/ev/src/deployment/index.ts",
      "packages/ev/src/middleware/index.ts",
      "packages/ev/src/navigation/index.ts",
      "packages/ev/src/plugin/index.ts",
      "packages/ev/src/query/index.ts",
      "packages/ev/src/route/index.ts",
      "packages/ev/src/server-context/index.ts",
      "packages/ev/src/transport/index.ts",
      "packages/plugin-qiankun/src/index.ts",
      "packages/plugin-qiankun/src/runtime.ts",
      "packages/server/src/index.ts",
      "packages/server/src/app/app.ts",
      "packages/server/src/framework-rendering/framework.ts",
      "packages/server/src/framework-rendering/react.ts",
      "packages/server/src/runtimes/fetch.ts",
      "packages/server/src/runtimes/node.ts",
      "packages/shared/src/index.ts",
      "packages/shared/src/_internal/static-json.ts",
      "packages/shared/src/http/index.ts",
      "packages/shared/src/manifest/index.ts",
    ];

    for (const relativeFile of facadeFiles) {
      const source = await fs.readFile(
        path.join(repoRoot, relativeFile),
        "utf-8",
      );
      expect(source, relativeFile).not.toMatch(
        /^(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:class|const|function|let|var)\s/m,
      );
    }
  });

  it("keeps @evjs/ev/build-tools narrowed to config loading", () => {
    expect(Object.keys(publicBuildTools).sort()).toEqual(["loadConfigFile"]);
  });

  it("separates HTTP handlers, middleware, and request context exports", () => {
    expect(Object.keys(apiAuthoring).sort()).toEqual([
      "http",
      "withMiddlewares",
    ]);
    expect(apiAuthoring.withMiddlewares).toBe(serverRuntime.withMiddlewares);
    expectTypeOf<apiAuthoring.RouteHandlerFn>().toEqualTypeOf<serverRuntime.RouteHandlerFn>();

    expect(Object.keys(middlewareAuthoring)).toEqual(["requestLogger"]);
    expect(middlewareAuthoring.requestLogger).toBe(serverRuntime.requestLogger);
    expectTypeOf<middlewareAuthoring.MiddlewareHandler>().toEqualTypeOf<serverRuntime.MiddlewareHandler>();
    expectTypeOf<middlewareAuthoring.MiddlewareChain>().toEqualTypeOf<serverRuntime.MiddlewareChain>();
    expectTypeOf<middlewareAuthoring.RequestLoggerOptions>().toEqualTypeOf<serverRuntime.RequestLoggerOptions>();
    expectTypeOf<middlewareAuthoring.RequestLogEntry>().toEqualTypeOf<serverRuntime.RequestLogEntry>();
    expect(serverContext).not.toHaveProperty("requestLogger");

    // @ts-expect-error MiddlewareHandler belongs to @evjs/ev/middleware.
    expectTypeOf<apiAuthoring.MiddlewareHandler>();
    // @ts-expect-error MiddlewareChain belongs to @evjs/ev/middleware.
    expectTypeOf<apiAuthoring.MiddlewareChain>();
    // @ts-expect-error RequestLoggerOptions belongs to @evjs/ev/middleware.
    expectTypeOf<apiAuthoring.RequestLoggerOptions>();
    // @ts-expect-error RequestLogEntry belongs to @evjs/ev/middleware.
    expectTypeOf<apiAuthoring.RequestLogEntry>();
    // @ts-expect-error MiddlewareHandler belongs to @evjs/ev/middleware.
    expectTypeOf<serverContext.MiddlewareHandler>();
    // @ts-expect-error MiddlewareChain belongs to @evjs/ev/middleware.
    expectTypeOf<serverContext.MiddlewareChain>();
    // @ts-expect-error RequestLoggerOptions belongs to @evjs/ev/middleware.
    expectTypeOf<serverContext.RequestLoggerOptions>();
    // @ts-expect-error RequestLogEntry belongs to @evjs/ev/middleware.
    expectTypeOf<serverContext.RequestLogEntry>();
  });

  it("keeps @evjs/ev/build-tools load-time imports out of React runtimes", async () => {
    const imports = await collectLoadTimeImportSpecifiers(
      path.join(repoRoot, "packages/ev/src/build-tools/index.ts"),
    );

    expect(imports.filter(isForbiddenBuildToolsLoadTimeImport)).toEqual([]);
  });

  it("keeps shared as a contract package instead of a feature package", async () => {
    const sharedPackageJson = await readPackageJson("shared");
    expect(runtimeDependencyNames(sharedPackageJson)).toEqual([]);

    const readme = await fs.readFile(
      path.join(repoRoot, "packages/shared/README.md"),
      "utf-8",
    );
    expect(readme).toContain(
      "Application code should not import this package directly",
    );
    expect(readme).toContain("@evjs/shared/manifest");
    expect(readme).toContain("@evjs/client");
    expect(readme).toContain("@evjs/server");
    expect(readme).toContain("build identifier validation");
    expect(readme).toContain("path pattern validation");
    expect(readme).toContain("server-function ID validation");
    expect(readme).not.toContain("npm install @evjs/shared");
    expect(readme).not.toContain('from "@evjs/shared";');
  });

  it("keeps root agent instructions discoverable and focused", async () => {
    const readme = await fs.readFile(path.join(repoRoot, "README.md"), "utf-8");
    const agentInstructions = await fs.readFile(
      path.join(repoRoot, "AGENTS.md"),
      "utf-8",
    );
    const contributing = await fs.readFile(
      path.join(repoRoot, "CONTRIBUTING.md"),
      "utf-8",
    );

    expect(readme).toContain("[AGENTS.md](./AGENTS.md)");
    expect(readme).not.toContain("[AGENT.md](./AGENT.md)");
    await expect(fs.access(path.join(repoRoot, "AGENT.md"))).rejects.toThrow();
    expect(agentInstructions).toContain("[ARCHITECTURE.md](./ARCHITECTURE.md)");
    expect(agentInstructions).toContain("[CONTRIBUTING.md](./CONTRIBUTING.md)");
    expect(agentInstructions).toContain("packages/ev/src/config/index.ts");
    expect(agentInstructions).toContain(
      "packages/ev/src/_internal/build/graph/*",
    );
    expect(agentInstructions).toContain("page-routes.ts");
    expect(agentInstructions).toContain(
      "packages/ev/tests/build-tools-graph-plan.test.ts",
    );
    expect(agentInstructions).toContain(
      "packages/ev/tests/build-tools-page-routes.test.ts",
    );
    expect(agentInstructions).toContain("`@evjs/ev/_internal/*`");
    expect(agentInstructions).toContain("`src/pages/**/page.*`");
    expect(agentInstructions).toContain("`src/apis/**/api.*`");
    expect(agentInstructions).toContain("`src/middlewares/middleware.*`");
    expect(agentInstructions).toContain(
      "withMiddlewares(handler, middlewares)",
    );
    expect(agentInstructions).toContain("English and Chinese documentation");
    expect(agentInstructions).not.toContain("## Package Map");
    expect(agentInstructions).not.toContain("## Common Mistakes");
    expect(contributing).toContain("## Focused Validation");
    expect(contributing).toContain("npx turbo run test --filter=@evjs/ev");
    expect(contributing).toContain("npm --workspace evjs-docs run build");
  });

  it("keeps quick starts on app APIs and direct runtimes in the README", async () => {
    const quickStartDocs = [
      "docs/docs/quick-start.md",
      "docs/i18n/zh-Hans/docusaurus-plugin-content-docs/current/quick-start.md",
    ];
    const docsWithoutLegacyFacadeGuidance = [
      "README.md",
      ...quickStartDocs,
      "docs/docs/roadmap.md",
      "docs/i18n/zh-Hans/docusaurus-plugin-content-docs/current/roadmap.md",
    ];

    const readme = await fs.readFile(path.join(repoRoot, "README.md"), "utf-8");
    expect(readme).toContain("@evjs/ev");
    expect(readme).toContain("@evjs/client");
    expect(readme).toContain("@evjs/server");
    expect(readme).toContain("@evjs/ev/server-context");
    expect(readme).toContain("@evjs/ev/transport");

    for (const doc of quickStartDocs) {
      const source = await fs.readFile(path.join(repoRoot, doc), "utf-8");
      expect(source).toContain("@evjs/ev");
      expect(source).toContain("@evjs/ev/route");
      expect(source).toContain("@evjs/ev/navigation");
      expect(source).toContain("@evjs/ev/query");
      expect(source).not.toContain("@evjs/client");
      expect(source).not.toContain("@evjs/server");
      expect(source).not.toContain('"@evjs/client": "<same version>"');
      expect(source).not.toContain('"@evjs/server": "<same version>"');
      expect(source).not.toContain("@evjs/ev/client");
      expect(source).not.toMatch(/@evjs\/ev\/server(?:[`"',\s]|$)/);
    }

    for (const doc of docsWithoutLegacyFacadeGuidance) {
      const source = await fs.readFile(path.join(repoRoot, doc), "utf-8");
      expect(source).not.toContain(
        "Direct `@evjs/client` and `@evjs/server` imports remain supported runtime",
      );
      expect(source).not.toContain(
        "直接从 `@evjs/client` 和 `@evjs/server` 导入仍然是受支持的 runtime 包边界",
      );
      expect(source).not.toContain("from the public `@evjs/client` package");
      expect(source).not.toContain("通过公开 `@evjs/client` 包");
    }
  });

  it("keeps root engineering guides aligned with package boundaries", async () => {
    const rootArchitecture = await fs.readFile(
      path.join(repoRoot, "ARCHITECTURE.md"),
      "utf-8",
    );
    const rootContributing = await fs.readFile(
      path.join(repoRoot, "CONTRIBUTING.md"),
      "utf-8",
    );

    for (const packageName of expectedPackageNames) {
      expect(rootArchitecture).toContain(packageName);
      expect(rootContributing).toContain(packageName);
    }
    expect(rootArchitecture).toContain("## Ownership Boundaries");
    expect(rootArchitecture).toContain("`@evjs/client`");
    expect(rootArchitecture).toContain(
      "The `@evjs/ev` root exposes config authoring in Node and a browser-safe HTTP",
    );
    expect(rootArchitecture).toContain("`@evjs/ev/config`");
    expect(rootArchitecture).toContain("Bundler adapters consume `BuildPlan`");
    expect(rootArchitecture).toContain(
      "Deployment adapters consume `BuildOutput`",
    );
    expect(rootContributing).toContain(
      'Internal workspace dependency versions remain `"*"`',
    );
    expect(rootContributing).toContain("Keep the `@evjs/ev` root small");
    expect(rootContributing).toContain("public application-authoring subpaths");
    expect(rootContributing).toContain("`@evjs/ev/_internal/*`");
    const pipelineStages = [
      "run configure hooks and resolve Application plugin settings",
      "create CoreGraph while resolving Page plugin settings",
      "collect generated contributions with emitIR/emitPageIR",
      "derive BuildPlan",
      "render the complete .ev image in memory",
      "select the successful revision and publish it on publishing paths",
      "run setup hooks",
    ];
    let previousStageIndex = -1;
    for (const stage of pipelineStages) {
      const stageIndex = rootContributing.indexOf(stage);
      expect(stageIndex).toBeGreaterThan(previousStageIndex);
      previousStageIndex = stageIndex;
    }
    expect(rootContributing).toContain(
      "`ev inspect` is the write-free exception",
    );
    expect(rootContributing).toContain(
      "Failed and semantically unchanged candidates never run setup",
    );
    expect(rootContributing).toContain(
      "after the adapter confirms the generated entry revision",
    );
    expect(rootArchitecture).toContain(
      "Publishing paths—build, prepare, analysis capture, and accepted development",
    );
    expect(rootArchitecture).toContain(
      "`inspectFrameworkBuild()` is the exception",
    );
    expect(rootArchitecture).toContain("never publishes `.ev` or generated");
  });

  it("keeps examples and templates on declared public packages", async () => {
    const violations: string[] = [];
    const sampleDirs = [
      ...(await listExampleDirs()),
      ...(await listTemplateDirs()),
    ];

    for (const sampleDir of sampleDirs) {
      const relativeSampleDir = path.relative(repoRoot, sampleDir);
      const packageJson = await readSamplePackageJson(sampleDir);
      const declaredDependencies = allDependencyNames(packageJson);

      for (const dependencyName of declaredDependencies) {
        if (
          dependencyName.startsWith("@evjs/") &&
          !allowedExamplePackageDependencies.has(dependencyName)
        ) {
          violations.push(
            `${path.relative(repoRoot, sampleDir)} declares ${dependencyName}`,
          );
        }
        if (
          dependencyName.startsWith("@evjs/bundler-") &&
          !isAllowedSampleBundlerDependency(relativeSampleDir, dependencyName)
        ) {
          violations.push(
            `${relativeSampleDir} declares adapter dependency ${dependencyName}`,
          );
        }
      }

      const sourceFiles = await listSourceFiles(sampleDir);
      for (const sourceFile of sourceFiles) {
        const relativeFile = path.relative(repoRoot, sourceFile);
        const source = await fs.readFile(sourceFile, "utf-8");

        for (const importSpecifier of parseEvjsImportSpecifiers(source)) {
          const packageName = packageNameFromSpecifier(importSpecifier);
          if (!declaredDependencies.has(packageName)) {
            violations.push(
              `${relativeFile} imports undeclared ${packageName}`,
            );
          }
          if (
            importSpecifier.startsWith("@evjs/shared") ||
            importSpecifier.startsWith("@evjs/create-app") ||
            importSpecifier.startsWith("@evjs/ev/_internal/build") ||
            importSpecifier.startsWith("@evjs/ev/_internal") ||
            forbiddenPackageNames.some(
              (forbiddenName) =>
                importSpecifier === forbiddenName ||
                importSpecifier.startsWith(`${forbiddenName}/`),
            )
          ) {
            violations.push(
              `${relativeFile} imports private ${importSpecifier}`,
            );
          }
          if (
            (importSpecifier.startsWith("@evjs/client/internal") ||
              importSpecifier.startsWith("@evjs/ev/_internal")) &&
            !relativeFile.endsWith("route-types.d.ts")
          ) {
            violations.push(
              `${relativeFile} imports generated-only ${importSpecifier}`,
            );
          }
          if (
            importSpecifier.startsWith("@evjs/bundler-") &&
            !relativeFile.endsWith("ev.config.ts")
          ) {
            violations.push(
              `${relativeFile} imports adapter outside config ${importSpecifier}`,
            );
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps examples and templates ignoring generated framework artifacts", async () => {
    const violations: string[] = [];
    const sampleDirs = [
      ...(await listExampleDirs()),
      ...(await listTemplateDirs()),
    ];

    for (const sampleDir of sampleDirs) {
      const relativeSampleDir = path.relative(repoRoot, sampleDir);
      const gitignorePath = path.join(sampleDir, ".gitignore");

      if (!(await fileExists(gitignorePath))) {
        violations.push(`${relativeSampleDir} is missing .gitignore`);
        continue;
      }

      const ignoredEntries = new Set(
        (await fs.readFile(gitignorePath, "utf-8"))
          .split(/\r?\n/)
          .map((entry) => entry.trim())
          .filter(Boolean),
      );

      for (const artifact of generatedFrameworkArtifacts) {
        if (!ignoredEntries.has(artifact)) {
          violations.push(
            `${relativeSampleDir}/.gitignore does not ignore ${artifact}`,
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps MPA examples router-free and runtime-light", async () => {
    const violations: string[] = [];
    const sampleDirs = [
      ...(await listExampleDirs()),
      ...(await listTemplateDirs()),
    ];

    for (const sampleDir of sampleDirs) {
      if (!(await sampleUsesMpaRouting(sampleDir))) continue;

      const relativeSampleDir = path.relative(repoRoot, sampleDir);
      const packageJson = await readSamplePackageJson(sampleDir);
      const declaredDependencies = allDependencyNames(packageJson);
      for (const packageName of ["@evjs/client", "@evjs/server"]) {
        if (declaredDependencies.has(packageName)) {
          violations.push(
            `${relativeSampleDir} declares ${packageName} with routing.mode: "mpa"`,
          );
        }
      }

      const sourceFiles = await listSourceFiles(sampleDir);
      for (const sourceFile of sourceFiles) {
        const relativeFile = path.relative(repoRoot, sourceFile);
        const source = await fs.readFile(sourceFile, "utf-8");
        for (const importSpecifier of parseEvjsImportSpecifiers(source)) {
          const packageName = packageNameFromSpecifier(importSpecifier);
          if (
            packageName === "@evjs/client" ||
            packageName === "@evjs/server"
          ) {
            violations.push(
              `${relativeFile} imports ${importSpecifier} with routing.mode: "mpa"`,
            );
          }
        }
      }

      for (const routeTypesFile of await listFilesNamed(
        sampleDir,
        "route-types.d.ts",
      )) {
        violations.push(
          `${path.relative(repoRoot, routeTypesFile)} should not exist in an MPA sample`,
        );
      }
    }

    expect(violations).toEqual([]);
  });

  it("detects evjs imports across static, side-effect, re-export, and dynamic syntax", () => {
    expect(
      parseEvjsImportSpecifiers(`
        import { defineConfig } from "@evjs/ev";
        import { Link } from "@evjs/ev/navigation";
        import { headers } from "@evjs/ev/server-context";
        import "@evjs/ev/_internal/server";
        export { initTransport } from "@evjs/ev/transport";
        export * from "@evjs/ev/_internal/client";
        const runtime = import("@evjs/shared/manifest");
      `),
    ).toEqual([
      "@evjs/ev",
      "@evjs/ev/navigation",
      "@evjs/ev/server-context",
      "@evjs/ev/_internal/server",
      "@evjs/ev/transport",
      "@evjs/ev/_internal/client",
      "@evjs/shared/manifest",
    ]);
  });

  it("keeps documentation code examples on public package imports", async () => {
    const violations: string[] = [];
    const docsFiles = await listDocumentationFiles();

    for (const docsFile of docsFiles) {
      const relativeFile = path.relative(repoRoot, docsFile);
      const source = await fs.readFile(docsFile, "utf-8");

      for (const importSpecifier of parseEvjsImportSpecifiers(source)) {
        const packageName = packageNameFromSpecifier(importSpecifier);
        if (!allowedDocumentationImportPackages.has(packageName)) {
          violations.push(
            `${relativeFile} imports non-documentation package ${importSpecifier}`,
          );
          continue;
        }

        if (
          importSpecifier.startsWith("@evjs/client/internal") ||
          importSpecifier.startsWith("@evjs/ev/_internal/build") ||
          importSpecifier.startsWith("@evjs/ev/_internal") ||
          importSpecifier.startsWith("@evjs/shared") ||
          forbiddenPackageNames.some(
            (forbiddenName) =>
              importSpecifier === forbiddenName ||
              importSpecifier.startsWith(`${forbiddenName}/`),
          )
        ) {
          violations.push(`${relativeFile} imports private ${importSpecifier}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps the lockfile on the intentional evjs package set", async () => {
    const lockfile = JSON.parse(
      await fs.readFile(path.join(repoRoot, "package-lock.json"), "utf-8"),
    ) as {
      packages?: Record<string, { name?: string }>;
    };

    const lockedPackageNames = [
      ...new Set(
        Object.values(lockfile.packages ?? {})
          .map((pkg) => pkg.name)
          .filter((name): name is string => typeof name === "string"),
      ),
    ].sort();
    const lockedEvjsPackageNames = lockedPackageNames.filter((name) =>
      name.startsWith("@evjs/"),
    );

    expect(lockedEvjsPackageNames).toEqual(expectedPackageNames);
    expect(lockedPackageNames).not.toEqual(
      expect.arrayContaining(forbiddenPackageNames),
    );
  });

  it("keeps @evjs/client published subpath exports intentional", async () => {
    const clientPackageJson = JSON.parse(
      await fs.readFile(
        path.join(repoRoot, "packages/client/package.json"),
        "utf-8",
      ),
    ) as {
      exports?: Record<string, unknown>;
    };

    const exportedSubpaths = Object.keys(
      clientPackageJson.exports ?? {},
    ).sort();
    expect(exportedSubpaths).toEqual([
      ".",
      "./http-api",
      "./internal",
      "./internal/http-api",
      "./internal/page-context",
      "./internal/react-page",
      "./internal/rsc-page-context",
      "./internal/rsc-runtime",
      "./transport",
    ]);
    expect(clientPackageJson.exports?.["./transport"]).toEqual({
      types: "./esm/server-functions/transport.d.ts",
      import: "./esm/server-functions/transport.js",
      default: "./esm/server-functions/transport.js",
    });
    expect(clientPackageJson.exports?.["./internal/http-api"]).toEqual({
      types: "./esm/http-api/internal.d.ts",
      import: "./esm/http-api/internal.js",
      default: "./esm/http-api/internal.js",
    });
    expect(exportedSubpaths).not.toEqual(
      expect.arrayContaining([
        "./app",
        "./internal/app",
        "./internal/page-route",
        "./internal/react",
        "./internal/shell",
        "./navigation",
        "./page-route",
        "./route",
        "./tanstack",
      ]),
    );
  });

  it("keeps @evjs/server subpath exports intentional and documented", async () => {
    const serverPackageJson = JSON.parse(
      await fs.readFile(
        path.join(repoRoot, "packages/server/package.json"),
        "utf-8",
      ),
    ) as {
      exports?: Record<string, unknown>;
    };

    const exportedSubpaths = Object.keys(
      serverPackageJson.exports ?? {},
    ).sort();
    expect(exportedSubpaths).toEqual([...expectedServerSubpathExports]);
    expect(exportedSubpaths).not.toEqual(
      expect.arrayContaining([...forbiddenServerSubpathExports]),
    );
    expect(
      serverPackageJson.exports?.["./internal/server-functions"],
    ).toBeUndefined();

    const readme = await fs.readFile(
      path.join(repoRoot, "packages/server/README.md"),
      "utf-8",
    );
    expect(readme).toContain("@evjs/server/node");
    expect(readme).toContain("@evjs/server/fetch");
    expect(readme).toContain("createServerFunctionRegistry");
    expect(readme).toContain("export const fetch = app.fetch;");
    expect(readme).not.toContain("@evjs/server/ecma");
  });
});

async function listPackageDirs(): Promise<string[]> {
  const entries = await fs.readdir(path.join(repoRoot, "packages"), {
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function readPackageName(packageDir: string): Promise<string> {
  const packageJson = await readPackageJson(packageDir);
  if (!packageJson.name) {
    throw new Error(`Missing package name for packages/${packageDir}`);
  }
  return packageJson.name;
}

type PackageJson = {
  name?: string;
  type?: string;
  types?: string;
  private?: boolean;
  license?: string;
  publishConfig?: {
    access?: string;
  };
  files?: string[];
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  exports?: Record<string, unknown>;
  scripts?: Record<string, string>;
};

async function readPackageJson(packageDir: string): Promise<PackageJson> {
  return JSON.parse(
    await fs.readFile(
      path.join(repoRoot, "packages", packageDir, "package.json"),
      "utf-8",
    ),
  ) as PackageJson;
}

async function readPackageJsonByName(
  packageName: keyof typeof packageDistribution,
): Promise<PackageJson> {
  return readPackageJson(packageDistribution[packageName].dir);
}

function runtimeDependencyNames(packageJson: PackageJson): string[] {
  return Object.keys(packageJson.dependencies ?? {}).sort();
}

function evjsRuntimeDependencyNames(packageJson: PackageJson): string[] {
  return runtimeDependencyNames(packageJson).filter((dependencyName) =>
    dependencyName.startsWith("@evjs/"),
  );
}

function allDependencyNames(packageJson: PackageJson): Set<string> {
  return new Set([
    ...Object.keys(packageJson.dependencies ?? {}),
    ...Object.keys(packageJson.devDependencies ?? {}),
    ...Object.keys(packageJson.peerDependencies ?? {}),
  ]);
}

function isAllowedSampleBundlerDependency(
  relativeSampleDir: string,
  dependencyName: string,
): boolean {
  const allowedSampleDirs = (
    allowedSampleBundlerDependencies as Record<string, readonly string[]>
  )[dependencyName];
  return allowedSampleDirs?.includes(relativeSampleDir) ?? false;
}

async function listExampleDirs(): Promise<string[]> {
  return listChildPackageDirs(path.join(repoRoot, "examples"));
}

async function listTemplateDirs(): Promise<string[]> {
  return listChildPackageDirs(
    path.join(repoRoot, "packages/create-app/templates"),
  );
}

async function listChildPackageDirs(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, {
    withFileTypes: true,
  });
  const dirs: string[] = [];

  for (const entry of entries) {
    const entryPath = path.join(root, entry.name);
    if (!(await isDirectory(entryPath))) {
      continue;
    }
    if (await fileExists(path.join(entryPath, "package.json"))) {
      dirs.push(entryPath);
    }
  }

  return dirs.sort();
}

async function readSamplePackageJson(sampleDir: string): Promise<PackageJson> {
  return JSON.parse(
    await fs.readFile(path.join(sampleDir, "package.json"), "utf-8"),
  ) as PackageJson;
}

async function sampleUsesMpaRouting(sampleDir: string): Promise<boolean> {
  const configPath = path.join(sampleDir, "ev.config.ts");
  if (!(await fileExists(configPath))) return false;
  const source = await fs.readFile(configPath, "utf-8");
  return /\bmode\s*:\s*["']mpa["']/.test(source);
}

async function listSourceFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const sourceFiles: string[] = [];

  for (const entry of entries) {
    if (
      [".turbo", "dist", "node_modules"].includes(entry.name) ||
      generatedFrameworkArtifacts.includes(
        entry.name as (typeof generatedFrameworkArtifacts)[number],
      )
    ) {
      continue;
    }

    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles.push(...(await listSourceFiles(entryPath)));
      continue;
    }

    if (entry.isFile() && isSourceFile(entryPath)) {
      sourceFiles.push(entryPath);
    }
  }

  return sourceFiles.sort();
}

async function listFilesNamed(dir: string, name: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    if ([".turbo", "dist", "node_modules"].includes(entry.name)) {
      continue;
    }

    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesNamed(entryPath, name)));
      continue;
    }

    if (entry.isFile() && entry.name === name) {
      files.push(entryPath);
    }
  }

  return files.sort();
}

async function listDocumentationFiles(): Promise<string[]> {
  return [
    ...(await listMarkdownFiles(path.join(repoRoot, "docs/docs"))),
    ...(await listMarkdownFiles(
      path.join(
        repoRoot,
        "docs/i18n/zh-Hans/docusaurus-plugin-content-docs/current",
      ),
    )),
  ].sort();
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const markdownFiles: string[] = [];

  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      markdownFiles.push(...(await listMarkdownFiles(entryPath)));
      continue;
    }

    if (entry.isFile() && path.extname(entryPath) === ".md") {
      markdownFiles.push(entryPath);
    }
  }

  return markdownFiles.sort();
}

function isSourceFile(filePath: string): boolean {
  return [".cjs", ".js", ".jsx", ".mjs", ".ts", ".tsx"].includes(
    path.extname(filePath),
  );
}

function parseEvjsImportSpecifiers(source: string): string[] {
  return Array.from(
    source.matchAll(
      /(?:from\s+["']|import\s+(?:[^"';]+\s+from\s+)?["']|import\s*\(\s*["'])(@evjs\/[^"']+)/g,
    ),
    (match) => match[1],
  );
}

async function collectLoadTimeImportSpecifiers(
  entryFile: string,
): Promise<string[]> {
  const visited = new Set<string>();
  const packageSpecifiers = new Set<string>();

  async function visit(sourceFile: string): Promise<void> {
    const normalizedSourceFile = path.normalize(sourceFile);
    if (visited.has(normalizedSourceFile)) return;
    visited.add(normalizedSourceFile);

    const source = await fs.readFile(normalizedSourceFile, "utf-8");
    for (const specifier of parseRuntimeImportSpecifiers(source)) {
      if (specifier.startsWith(".")) {
        const resolved = await resolveRelativeSourceImport(
          normalizedSourceFile,
          specifier,
        );
        if (resolved) {
          await visit(resolved);
        }
        continue;
      }

      packageSpecifiers.add(specifier);
    }
  }

  await visit(entryFile);
  return [...packageSpecifiers].sort();
}

function parseRuntimeImportSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const importPattern =
    /^\s*import\s+(?!type\b)(?:[^"';]+?\s+from\s+)?["']([^"']+)["']/gm;
  const exportPattern =
    /^\s*export\s+(?!type\b)(?:[^"';]+?\s+from\s+)?["']([^"']+)["']/gm;

  for (const match of source.matchAll(importPattern)) {
    specifiers.push(match[1]);
  }
  for (const match of source.matchAll(exportPattern)) {
    specifiers.push(match[1]);
  }

  return specifiers;
}

async function resolveRelativeSourceImport(
  sourceFile: string,
  specifier: string,
): Promise<string | undefined> {
  const absolutePath = path.resolve(path.dirname(sourceFile), specifier);
  const candidates = sourceImportCandidates(absolutePath);

  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

function sourceImportCandidates(absolutePath: string): string[] {
  const ext = path.extname(absolutePath);
  if (ext) {
    const withoutExt = absolutePath.slice(0, -ext.length);
    return [
      absolutePath,
      `${withoutExt}.ts`,
      `${withoutExt}.tsx`,
      `${withoutExt}.mts`,
      `${withoutExt}.cts`,
      `${withoutExt}.js`,
      `${withoutExt}.jsx`,
      `${withoutExt}.mjs`,
      `${withoutExt}.cjs`,
    ];
  }

  return [
    `${absolutePath}.ts`,
    `${absolutePath}.tsx`,
    `${absolutePath}.mts`,
    `${absolutePath}.cts`,
    `${absolutePath}.js`,
    `${absolutePath}.jsx`,
    `${absolutePath}.mjs`,
    `${absolutePath}.cjs`,
    path.join(absolutePath, "index.ts"),
    path.join(absolutePath, "index.tsx"),
    path.join(absolutePath, "index.js"),
    path.join(absolutePath, "index.jsx"),
  ];
}

function isForbiddenBuildToolsLoadTimeImport(specifier: string): boolean {
  return forbiddenBuildToolsLoadTimeImports.some((forbiddenSpecifier) => {
    if (forbiddenSpecifier.startsWith("@evjs/")) {
      return specifier === forbiddenSpecifier;
    }
    return (
      specifier === forbiddenSpecifier ||
      specifier.startsWith(`${forbiddenSpecifier}/`)
    );
  });
}

function packageNameFromSpecifier(specifier: string): string {
  const [scope, name] = specifier.split("/");
  return `${scope}/${name}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isDirectory();
  } catch {
    return false;
  }
}

async function packagesWithRuntimeDependency(
  dependencyName: string,
): Promise<string[]> {
  const consumers: string[] = [];

  for (const packageName of expectedPackageNames) {
    const packageJson = await readPackageJsonByName(packageName);
    if (runtimeDependencyNames(packageJson).includes(dependencyName)) {
      if (!packageJson.name) {
        throw new Error(`Missing package name for dependency consumer`);
      }
      consumers.push(packageJson.name);
    }
  }

  return consumers.sort();
}
