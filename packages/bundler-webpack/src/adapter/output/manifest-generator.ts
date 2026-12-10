import fs from "node:fs";
import path from "node:path";
import {
  assertBundlerEmittedFiles,
  assertBundlerServerJavaScriptInventory,
  assertPortableRelativeBrowserArtifactPath,
  type BundlerBuildFacts,
  cloneEntryAssetGroups,
  includeAdapterStatsFile as includeSharedAdapterStatsFile,
  isJavaScriptStatsAsset,
  normalizeStatsAssetName,
  portableArtifactPathsConflict,
  readBundlerEmittedFiles,
  readBundlerEntrypointAssets,
  resolveBuildOutputPaths,
  resolveBundlerClientEntryAssets,
  resolveBundlerServerEntryAssets,
} from "@evjs/ev/_internal/build";
import type { AssetGroup, BuildPlan } from "@evjs/shared/manifest";
import { assertBuildOutputLinkInputClientAssets } from "@evjs/shared/manifest";

export interface WebpackStatsAsset {
  info?: {
    hotModuleReplacement?: boolean;
  };
  name?: string;
}

export interface WebpackStatsEntrypoint {
  assets?: Array<string | WebpackStatsAsset>;
}

export interface WebpackStatsLike {
  assets?: Array<string | WebpackStatsAsset>;
  /** Assets emitted only by the isolated build-phase server compiler. */
  buildOnlyAssets?: Array<string | WebpackStatsAsset>;
  entrypoints?: Record<string, WebpackStatsEntrypoint>;
}

export class WebpackManifestGenerator {
  private clientEntryAssets: Record<string, AssetGroup> = {};
  private serverEntryAssets: Record<string, AssetGroup> = {};

  constructor(
    private cwd: string,
    private plan: BuildPlan,
    private clientStats?: WebpackStatsLike,
    private serverStats?: WebpackStatsLike,
    private copiedServerPublicFiles: readonly string[] = readServerPublicAssetFiles(
      serverStats,
    ),
  ) {}

  collectBuildFacts(): BundlerBuildFacts {
    const outputPaths = resolveBuildOutputPaths(this.cwd, this.plan);
    const excludedClientAssets =
      this.plan.mode === "development"
        ? readWebpackHotUpdateAssetNames(this.clientStats)
        : undefined;
    const clientEntrypoints = readBundlerEntrypointAssets(this.clientStats, {
      excludedJavaScriptAssets: excludedClientAssets,
    });
    this.clientEntryAssets = resolveBundlerClientEntryAssets(
      this.plan,
      clientEntrypoints,
      "Webpack client stats",
    );
    assertBuildOutputLinkInputClientAssets({
      plan: this.plan,
      clientEntryAssets: this.clientEntryAssets,
    });

    this.serverEntryAssets = resolveBundlerServerEntryAssets(
      this.plan,
      readBundlerEntrypointAssets(this.serverStats),
      "Webpack server stats",
    );
    assertSelfContainedWebpackServerEntries(
      this.plan,
      this.serverEntryAssets,
      this.serverStats,
    );
    const hasPhysicalServerOutput = this.plan.entries.some(
      (entry) => entry.environment === "server" && entry.phase !== "build",
    );
    const clientBundlerFiles = readWebpackEmittedFiles(this.clientStats);
    const copiedServerPublicFiles = [...this.copiedServerPublicFiles];
    const clientEmittedFiles =
      clientBundlerFiles || copiedServerPublicFiles.length > 0
        ? mergePortableFiles(clientBundlerFiles ?? [], copiedServerPublicFiles)
        : undefined;
    const serverEmittedFiles = hasPhysicalServerOutput
      ? readWebpackEmittedFiles(this.serverStats)
      : undefined;
    const emittedFiles = {
      ...(clientEmittedFiles
        ? {
            client: clientBundlerFiles
              ? includeAdapterStatsFile(clientEmittedFiles)
              : clientEmittedFiles,
          }
        : {}),
      ...(serverEmittedFiles
        ? { server: includeAdapterStatsFile(serverEmittedFiles) }
        : {}),
    };

    const facts: BundlerBuildFacts = {
      ...(Object.keys(emittedFiles).length > 0 ? { emittedFiles } : {}),
      clientEntryAssets: cloneEntryAssetGroups(this.clientEntryAssets),
      serverEntryAssets: cloneEntryAssetGroups(this.serverEntryAssets),
      rscManifests: readRscManifests(outputPaths.clientDir),
    };
    assertBundlerEmittedFiles(facts.emittedFiles);
    return facts;
  }
}

export function readWebpackEmittedFiles(
  stats: WebpackStatsLike | undefined,
): string[] | undefined {
  return readBundlerEmittedFiles(stats, "Webpack", {
    skipUndefinedNames: true,
  });
}

export function readServerPublicAssetFiles(
  stats: WebpackStatsLike | undefined,
): string[] {
  return readServerNonExecutableAssetFiles(stats).filter((name) =>
    name.endsWith(".css"),
  );
}

export function readServerNonExecutableAssetFiles(
  stats: WebpackStatsLike | undefined,
): string[] {
  const files: string[] = [];
  for (const entrypoint of Object.values(stats?.entrypoints ?? {})) {
    for (const asset of entrypoint.assets ?? []) {
      const rawName = typeof asset === "string" ? asset : asset.name;
      const name = normalizeStatsAssetName(rawName);
      if (!name?.endsWith(".css")) continue;
      files.push(
        assertPortableRelativeBrowserArtifactPath(
          name,
          `Webpack emitted server CSS asset ${JSON.stringify(rawName)}`,
        ),
      );
    }
  }
  for (const asset of [
    ...(stats?.assets ?? []),
    ...(stats?.buildOnlyAssets ?? []),
  ]) {
    const rawName = typeof asset === "string" ? asset : asset.name;
    const name = normalizeStatsAssetName(rawName);
    if (!name || isServerExecutableArtifact(name)) continue;
    files.push(
      assertPortableRelativeBrowserArtifactPath(
        name,
        `Webpack emitted build-only public asset ${JSON.stringify(rawName)}`,
      ),
    );
  }
  return [...new Set(files)];
}

function isServerExecutableArtifact(name: string): boolean {
  return isJavaScriptStatsAsset(name) || /\.(?:[cm]?js)\.map$/iu.test(name);
}

function mergePortableFiles(...groups: string[][]): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const file of groups.flat()) {
    if (seen.has(file)) continue;
    seen.add(file);
    files.push(file);
  }
  return files;
}

export function assertWebpackAdapterStatsPathAvailable(
  files: readonly string[],
): void {
  const collision = files.find((file) =>
    portableArtifactPathsConflict(file, "stats.json"),
  );
  if (collision) {
    throw new Error(
      `[evjs] Webpack emitted asset "${collision}" conflicts with adapter-owned "stats.json" on portable file systems. Rename the Webpack asset.`,
    );
  }
}

function includeAdapterStatsFile(files: string[]): string[] {
  assertWebpackAdapterStatsPathAvailable(files);
  return includeSharedAdapterStatsFile(files);
}

function readWebpackHotUpdateAssetNames(
  stats: WebpackStatsLike | undefined,
): Set<string> {
  const names = new Set<string>();
  for (const asset of stats?.assets ?? []) {
    if (typeof asset === "string" || !asset.info?.hotModuleReplacement) {
      continue;
    }
    const name = normalizeStatsAssetName(asset.name);
    if (name) names.add(name);
  }
  return names;
}

function assertSelfContainedWebpackServerEntries(
  plan: BuildPlan,
  entryAssets: Record<string, AssetGroup>,
  stats: WebpackStatsLike | undefined,
): void {
  const runtimeEntries = plan.entries.filter(
    (entry) => entry.environment === "server" && entry.phase !== "build",
  );
  const buildEntries = plan.entries.filter(
    (entry) => entry.environment === "server" && entry.phase === "build",
  );
  assertBundlerServerJavaScriptInventory(
    "Webpack runtime server stats",
    stats?.assets,
    runtimeEntries.flatMap(
      (entry) => getOwn(entryAssets, entry.name)?.js ?? [],
    ),
    { rejectUnowned: true },
  );
  assertBundlerServerJavaScriptInventory(
    "Webpack build-only server stats",
    stats?.buildOnlyAssets,
    buildEntries.flatMap((entry) => getOwn(entryAssets, entry.name)?.js ?? []),
    { rejectUnowned: true },
  );
}

function getOwn<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function readRscManifests(clientDir: string):
  | {
      clientReferenceManifest?: Record<string, unknown>;
    }
  | undefined {
  const clientReferenceManifest = readJsonObject(
    path.join(clientDir, "react-client-manifest.json"),
  );
  if (!clientReferenceManifest) return undefined;
  return {
    clientReferenceManifest,
  };
}

function readJsonObject(file: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(file)) return undefined;
  const value = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}
