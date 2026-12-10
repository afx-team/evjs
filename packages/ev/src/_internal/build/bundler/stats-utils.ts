import {
  type AssetGroup,
  assertServerRelativeArtifactPath,
} from "@evjs/shared/manifest";
import { assertPortableRelativeArtifactPath } from "../output/portable-artifact-path.js";

export type BundlerStatsAssetLike = string | { name?: string };

export interface BundlerStatsEntrypointLike {
  assets?: readonly BundlerStatsAssetLike[];
}

export interface BundlerStatsLike {
  assets?: readonly BundlerStatsAssetLike[];
  entrypoints?: Record<string, BundlerStatsEntrypointLike>;
}

export function normalizeStatsAssetName(
  name: string | undefined,
): string | undefined {
  return name?.replace(/^\.\//, "");
}

export function readStatsAssetName(
  asset: BundlerStatsAssetLike,
): string | undefined {
  return typeof asset === "string" ? asset : asset.name;
}

export function isJavaScriptStatsAsset(name: string): boolean {
  return /\.(?:cjs|mjs|js)$/.test(name);
}

export function cloneEntryAssetGroups(
  entries: Record<string, AssetGroup>,
): Record<string, AssetGroup> {
  return Object.fromEntries(
    Object.entries(entries).map(([name, assets]) => [
      name,
      { js: [...assets.js], css: [...assets.css] },
    ]),
  );
}

export function readBundlerEntrypointAssets(
  stats: BundlerStatsLike | undefined,
  options: { excludedJavaScriptAssets?: ReadonlySet<string> } = {},
): Record<string, AssetGroup> {
  const byName: Record<string, AssetGroup> = {};

  for (const [name, entry] of Object.entries(stats?.entrypoints ?? {})) {
    const js: string[] = [];
    const css: string[] = [];
    for (const asset of entry.assets ?? []) {
      const assetName = normalizeStatsAssetName(readStatsAssetName(asset));
      if (
        assetName &&
        isJavaScriptStatsAsset(assetName) &&
        !options.excludedJavaScriptAssets?.has(assetName)
      ) {
        js.push(assetName);
      } else if (assetName?.endsWith(".css")) {
        css.push(assetName);
      }
    }

    Object.defineProperty(byName, name, {
      configurable: true,
      enumerable: true,
      value: {
        js: [...new Set(js)],
        css: [...new Set(css)],
      },
      writable: true,
    });
  }

  return byName;
}

export function readBundlerEmittedFiles(
  stats: Pick<BundlerStatsLike, "assets"> | undefined,
  bundlerLabel: string,
  options: { skipUndefinedNames?: boolean } = {},
): string[] | undefined {
  if (!stats?.assets) return undefined;

  const files: string[] = [];
  const seen = new Set<string>();
  for (const asset of stats.assets) {
    const rawName = readStatsAssetName(asset);
    if (rawName === undefined && options.skipUndefinedNames) continue;
    const name = assertPortableRelativeArtifactPath(
      normalizeStatsAssetName(rawName),
      `${bundlerLabel} emitted asset ${JSON.stringify(rawName)}`,
    );
    if (seen.has(name)) continue;
    seen.add(name);
    files.push(name);
  }
  return files;
}

export function assertBundlerServerJavaScriptInventory(
  source: string,
  assets: readonly BundlerStatsAssetLike[] | undefined,
  ownedJavaScript: readonly string[],
  options: { rejectUnowned?: boolean } = {},
): void {
  if (assets === undefined) {
    if (ownedJavaScript.length === 0) return;
    throw new Error(
      `[evjs] ${source} must provide a complete emitted asset inventory for ${ownedJavaScript.length} server entry asset(s).`,
    );
  }
  const emittedJavaScript = new Set<string>();
  for (const asset of assets) {
    const rawName = readStatsAssetName(asset);
    const name = normalizeStatsAssetName(rawName);
    if (!name || !isJavaScriptStatsAsset(name)) continue;
    emittedJavaScript.add(
      assertServerRelativeArtifactPath(
        name,
        `${source} JavaScript asset ${JSON.stringify(rawName)}`,
      ),
    );
  }
  const owned = new Set(ownedJavaScript);
  for (const asset of owned) {
    if (emittedJavaScript.has(asset)) continue;
    throw new Error(
      `[evjs] ${source} are missing exact server entry JavaScript asset "${asset}" from the complete emitted inventory.`,
    );
  }
  if (options.rejectUnowned) {
    for (const asset of emittedJavaScript) {
      if (owned.has(asset)) continue;
      throw new Error(
        `[evjs] ${source} emitted unowned JavaScript asset "${asset}". Every server entry must be self-contained in its exact entry asset.`,
      );
    }
  }
}

export function includeAdapterStatsFile(files: readonly string[]): string[] {
  return files.includes("stats.json") ? [...files] : [...files, "stats.json"];
}
