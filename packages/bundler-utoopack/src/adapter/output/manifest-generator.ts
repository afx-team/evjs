import fs from "node:fs";
import path from "node:path";
import {
  assertBundlerEmittedFiles,
  assertBundlerServerJavaScriptInventory,
  type BundlerBuildFacts,
  type BundlerStatsAssetLike,
  type BundlerStatsLike,
  cloneEntryAssetGroups,
  type ResolvedBuildOutputPaths,
  readBundlerEmittedFiles,
  readBundlerEntrypointAssets,
  resolveBuildOutputPaths,
  resolveBundlerClientEntryAssets,
  resolveBundlerServerEntryAssets,
} from "@evjs/ev/_internal/build";
import type { AssetGroup, BuildPlan } from "@evjs/shared/manifest";
import { assertBuildOutputLinkInputClientAssets } from "@evjs/shared/manifest";

type UtoopackStatsAsset = BundlerStatsAssetLike;
type UtoopackStatsLike = BundlerStatsLike;

export class UtoopackManifestGenerator {
  private outputPaths: ResolvedBuildOutputPaths;
  private plan: BuildPlan;
  private clientEntryAssets: Record<string, AssetGroup> = {};
  private serverEntryAssets: Record<string, AssetGroup> = {};
  private clientEmittedFiles: string[] | undefined;
  private serverEmittedFiles: string[] | undefined;

  constructor(cwd: string, plan: BuildPlan) {
    this.outputPaths = resolveBuildOutputPaths(cwd, plan);
    this.plan = plan;
  }

  async loadClientStats() {
    const statsPath = path.join(this.outputPaths.clientDir, "stats.json");
    if (!fs.existsSync(statsPath)) {
      this.clientEntryAssets = {};
      this.clientEmittedFiles = undefined;
      const clientEntries = this.plan.entries.filter(
        (entry) => entry.environment === "client",
      );
      if (clientEntries.length > 0) {
        throw new Error(
          `[evjs] Utoopack did not emit client stats for BuildPlan ${formatEntryList(clientEntries)} at "${formatStatsPath(this.outputPaths.rootDir, statsPath)}".`,
        );
      }
      return;
    }

    let value: unknown;
    try {
      const statsStr = await fs.promises.readFile(statsPath, "utf-8");
      value = JSON.parse(statsStr);
    } catch (error) {
      throw new Error(
        `[evjs] Failed to read Utoopack client stats at "${formatStatsPath(this.outputPaths.rootDir, statsPath)}".`,
        { cause: error },
      );
    }
    const stats = assertUtoopackStats(
      value,
      `Utoopack client stats at "${formatStatsPath(this.outputPaths.rootDir, statsPath)}"`,
    );
    const byName = readBundlerEntrypointAssets(stats);
    if (!this.plan.entries.some((entry) => entry.environment === "client")) {
      delete byName.__evjs_server_build__;
    }

    this.clientEntryAssets = resolveBundlerClientEntryAssets(
      this.plan,
      byName,
      "Utoopack client stats",
    );
    this.clientEmittedFiles = readBundlerEmittedFiles(stats, "Utoopack");
  }

  async loadServerStats() {
    this.serverEntryAssets = {};
    this.serverEmittedFiles = undefined;

    const serverEntries = this.plan.entries.filter(
      (entry) => entry.environment === "server",
    );
    if (serverEntries.length === 0) return;

    const statsPath = path.join(this.outputPaths.serverDir, "stats.json");
    if (!fs.existsSync(statsPath)) {
      throw new Error(
        `[evjs] Utoopack did not emit server stats for BuildPlan ${formatEntryList(serverEntries)} at "${formatStatsPath(this.outputPaths.rootDir, statsPath)}". Server entries cannot be inferred safely from arbitrary JavaScript files.`,
      );
    }

    let value: unknown;
    try {
      const statsStr = await fs.promises.readFile(statsPath, "utf-8");
      value = JSON.parse(statsStr);
    } catch (error) {
      throw new Error(
        `[evjs] Failed to read Utoopack server stats for BuildPlan ${formatEntryList(serverEntries)} at "${formatStatsPath(this.outputPaths.rootDir, statsPath)}".`,
        { cause: error },
      );
    }
    const stats = assertUtoopackStats(
      value,
      `Utoopack server stats at "${formatStatsPath(this.outputPaths.rootDir, statsPath)}"`,
    );

    let byName: Record<string, AssetGroup>;
    try {
      byName = readBundlerEntrypointAssets(stats);
    } catch (error) {
      throw new Error(
        `[evjs] Utoopack server stats at "${formatStatsPath(this.outputPaths.rootDir, statsPath)}" do not contain readable entrypoint assets.`,
        { cause: error },
      );
    }
    byName = projectNativeServerRuntimeEntrypoint(this.plan, byName);
    byName = selectServerEntrypointAssets(this.plan, byName);
    this.serverEntryAssets = resolveBundlerServerEntryAssets(
      this.plan,
      byName,
      "Utoopack server stats",
    );
    assertBundlerServerJavaScriptInventory(
      "Utoopack server stats",
      stats.assets,
      Object.values(this.serverEntryAssets).flatMap((assets) => assets.js),
    );
    this.serverEmittedFiles = readBundlerEmittedFiles(stats, "Utoopack");
  }

  async collectBuildFacts({
    environment,
  }: {
    environment?: "client" | "server";
  } = {}): Promise<BundlerBuildFacts> {
    if (environment !== "server") await this.loadClientStats();
    if (environment !== "client") await this.loadServerStats();
    const emittedFiles = {
      ...(environment !== "server" && this.clientEmittedFiles
        ? { client: includeAdapterStatsFile(this.clientEmittedFiles) }
        : {}),
      ...(environment !== "client" && this.serverEmittedFiles
        ? { server: includeAdapterStatsFile(this.serverEmittedFiles) }
        : {}),
    };

    const facts: BundlerBuildFacts = {
      ...(Object.keys(emittedFiles).length > 0 ? { emittedFiles } : {}),
      clientEntryAssets:
        environment === "server"
          ? {}
          : cloneEntryAssetGroups(this.clientEntryAssets),
      ...(environment !== "client"
        ? { serverEntryAssets: cloneEntryAssetGroups(this.serverEntryAssets) }
        : {}),
    };
    assertBundlerEmittedFiles(facts.emittedFiles);
    if (environment !== "server") {
      assertBuildOutputLinkInputClientAssets({
        plan: this.plan,
        clientEntryAssets: facts.clientEntryAssets,
      });
    }
    return facts;
  }

  async build(): Promise<BundlerBuildFacts> {
    return this.collectBuildFacts();
  }

  async watch(onUpdate?: (result: BundlerBuildFacts) => void | Promise<void>) {
    const output = await this.build();
    await onUpdate?.(output);
  }

  async close() {}
}

/**
 * Utoopack's legacy scalar server entry accepts one import but no entry name,
 * so its stats expose that entry under a generated native name. Canonicalize
 * only the one shape the adapter can identify without guessing: one planned
 * runtime entry, owned by plan.server.entry, and one emitted stats entrypoint.
 */
function projectNativeServerRuntimeEntrypoint(
  plan: BuildPlan,
  available: Record<string, AssetGroup>,
): Record<string, AssetGroup> {
  const planned = plan.entries.filter(
    (entry) => entry.environment === "server",
  );
  const entry = planned[0];
  if (
    planned.length !== 1 ||
    !entry ||
    entry.kind !== "server-runtime" ||
    plan.server.entry !== entry.import ||
    Object.hasOwn(available, entry.name)
  ) {
    return available;
  }

  const nativeEntrypoints = Object.entries(available);
  if (nativeEntrypoints.length !== 1) return available;

  const assets = nativeEntrypoints[0]?.[1];
  if (!assets) return available;

  const projected: Record<string, AssetGroup> = {};
  defineRecordValue(projected, entry.name, assets);
  return projected;
}

function formatStatsPath(rootDir: string, statsPath: string): string {
  return path.relative(rootDir, statsPath).split(path.sep).join("/");
}

function formatEntryList(entries: BuildPlan["entries"]): string {
  if (entries.length === 1) return `entry "${entries[0]?.name}"`;
  return `entries ${entries.map((entry) => `"${entry.name}"`).join(", ")}`;
}

function assertUtoopackStats(
  value: unknown,
  source: string,
): UtoopackStatsLike {
  if (!isRecord(value)) {
    throw new Error(`[evjs] ${source} must be an object.`);
  }
  assertStatsAssetList(value.assets, `${source}.assets`);
  if (value.entrypoints !== undefined && !isRecord(value.entrypoints)) {
    throw new Error(`[evjs] ${source}.entrypoints must be an object.`);
  }
  for (const [name, entrypoint] of Object.entries(value.entrypoints ?? {})) {
    if (!isRecord(entrypoint)) {
      throw new Error(
        `[evjs] ${source}.entrypoints.${name} must be an object.`,
      );
    }
    assertStatsAssetList(
      entrypoint.assets,
      `${source}.entrypoints.${name}.assets`,
    );
  }
  return value as UtoopackStatsLike;
}

function assertStatsAssetList(value: unknown, source: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || !value.every(isStatsAsset)) {
    throw new Error(
      `[evjs] ${source} must be an array of asset names or asset records.`,
    );
  }
}

function isStatsAsset(value: unknown): value is UtoopackStatsAsset {
  return (
    typeof value === "string" ||
    (isRecord(value) &&
      (value.name === undefined || typeof value.name === "string"))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function selectServerEntrypointAssets(
  plan: BuildPlan,
  available: Record<string, AssetGroup>,
): Record<string, AssetGroup> {
  const plannedEntries = plan.entries.filter(
    (entry) => entry.environment === "server",
  );
  const plannedNames = new Set(plannedEntries.map((entry) => entry.name));
  const hasPageServerEntry = plannedEntries.some(
    (entry) => entry.kind === "page-server",
  );
  const strictNamedEntryNames = new Set(
    plannedEntries
      .filter(
        (entry) =>
          entry.kind === "page-server" ||
          (hasPageServerEntry && entry.kind === "server-runtime"),
      )
      .map((entry) => entry.name),
  );
  const selected: Record<string, AssetGroup> = {};

  for (const [name, assets] of Object.entries(available)) {
    defineRecordValue(
      selected,
      name,
      plannedNames.has(name)
        ? {
            js: [
              selectServerJavaScriptAsset(
                name,
                assets,
                !strictNamedEntryNames.has(name),
              ),
            ],
            css: [...assets.css],
          }
        : assets,
    );
  }

  return selected;
}

function selectServerJavaScriptAsset(
  entryName: string,
  assets: AssetGroup,
  allowUnmatchedSingleAsset: boolean,
): string {
  const candidates = assets.js.filter((asset) =>
    isNamedEntryAsset(entryName, asset),
  );
  if (candidates.length === 1) return candidates[0] as string;
  if (allowUnmatchedSingleAsset && assets.js.length === 1) {
    return assets.js[0] as string;
  }
  throw new Error(
    `[evjs] Utoopack server stats entrypoint "${entryName}" must identify exactly one JavaScript entry asset; found ${assets.js.length} JavaScript assets and ${candidates.length} named candidates.`,
  );
}

function isNamedEntryAsset(entryName: string, asset: string): boolean {
  const fileName = asset.split("/").pop() ?? asset;
  return fileName === `${entryName}.js` || fileName.startsWith(`${entryName}.`);
}

function includeAdapterStatsFile(files: string[]): string[] {
  return files.includes("stats.json") ? [...files] : [...files, "stats.json"];
}

function defineRecordValue<T>(
  record: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(record, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}
