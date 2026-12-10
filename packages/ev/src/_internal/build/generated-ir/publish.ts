import fs from "node:fs/promises";
import path from "node:path";
import type { BuildPlan, CoreGraph } from "@evjs/shared/manifest";
import { toPosixPath } from "../utils.js";

export const GENERATED_IR_DIR = ".ev";
export const GENERATED_IR_MANIFEST = "manifest.json";
export const GENERATED_IR_TYPES = "types.d.ts";

export interface GeneratedIRImageFile {
  /** Portable path relative to the canonical `.ev` root. */
  readonly file: string;
  readonly source: string;
}

/**
 * Fully rendered framework IR ready for filesystem publication.
 *
 * `files` intentionally excludes `manifest.json`: publication writes every
 * other leaf first and uses `manifest` as the completion marker.
 */
export interface GeneratedIRImage {
  readonly files: readonly GeneratedIRImageFile[];
  readonly manifest: string;
}

/**
 * Incrementally reconcile canonical `.ev` from a fully rendered image.
 *
 * Unchanged files keep their existing mtimes to preserve bundler and editor
 * incremental caches. When any mutation is required, `manifest.json` is removed
 * before writing and written last so a failed publication never leaves a
 * partial tree mistaken for a complete framework IR generation.
 */
export async function publishFrameworkIR(
  cwd: string,
  image: GeneratedIRImage,
): Promise<void> {
  const rootDir = path.resolve(cwd, GENERATED_IR_DIR);
  const prepared = validateGeneratedIRImage(rootDir, image);
  const manifestFile = path.join(rootDir, GENERATED_IR_MANIFEST);

  const rootStat = await fs.lstat(rootDir).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return undefined;
    }
    throw error;
  });

  if (rootStat && (!rootStat.isDirectory() || rootStat.isSymbolicLink())) {
    await fs.rm(rootDir, { recursive: true, force: true });
  }

  const desiredFiles = new Map<string, string>();
  const desiredDirs = new Set<string>();
  for (const { file, source } of prepared.files) {
    desiredFiles.set(file, source);
    let parent = path.posix.dirname(file);
    while (parent !== "." && parent !== "") {
      desiredDirs.add(parent);
      parent = path.posix.dirname(parent);
    }
  }

  const existingFiles = new Set<string>();
  const existingDirs = new Set<string>();
  const nonRegularEntries = new Set<string>();

  if (rootStat?.isDirectory() && !rootStat.isSymbolicLink()) {
    await collectExistingIRTree(
      rootDir,
      "",
      existingFiles,
      existingDirs,
      nonRegularEntries,
    );
  }

  const pathsToRemove = new Set<string>(nonRegularEntries);
  for (const file of existingFiles) {
    if (file === GENERATED_IR_MANIFEST) continue;
    if (!desiredFiles.has(file) || desiredDirs.has(file)) {
      pathsToRemove.add(file);
    }
  }
  for (const dir of existingDirs) {
    if (desiredFiles.has(dir)) {
      pathsToRemove.add(dir);
    }
  }

  const filesToWrite: Array<{ file: string; source: string }> = [];
  for (const { file, source } of prepared.files) {
    if (existingFiles.has(file) && !pathsToRemove.has(file)) {
      const outputFile = path.resolve(rootDir, ...file.split("/"));
      const existingContent = await fs
        .readFile(outputFile, "utf-8")
        .catch(() => undefined);
      if (existingContent === source) continue;
    }
    filesToWrite.push({ file, source });
  }

  const staleEmptyDirs = [...existingDirs]
    .filter(
      (dir) =>
        !desiredDirs.has(dir) &&
        !pathsToRemove.has(dir) &&
        !isDescendantOfAny(dir, pathsToRemove),
    )
    .sort((left, right) => right.length - left.length);

  let manifestUnchanged = false;
  if (
    existingFiles.has(GENERATED_IR_MANIFEST) &&
    !nonRegularEntries.has(GENERATED_IR_MANIFEST)
  ) {
    const existingManifest = await fs
      .readFile(manifestFile, "utf-8")
      .catch(() => undefined);
    manifestUnchanged = existingManifest === prepared.manifest;
  }

  if (
    filesToWrite.length === 0 &&
    pathsToRemove.size === 0 &&
    staleEmptyDirs.length === 0 &&
    manifestUnchanged
  ) {
    return;
  }

  if (
    existingFiles.has(GENERATED_IR_MANIFEST) ||
    nonRegularEntries.has(GENERATED_IR_MANIFEST)
  ) {
    await fs.rm(manifestFile, { recursive: true, force: true });
  }

  await fs.mkdir(rootDir, { recursive: true });

  for (const relativePath of pathsToRemove) {
    const targetPath = path.resolve(rootDir, ...relativePath.split("/"));
    await fs.rm(targetPath, { recursive: true, force: true });
  }

  for (const dir of staleEmptyDirs) {
    const dirPath = path.resolve(rootDir, ...dir.split("/"));
    await fs.rm(dirPath, { recursive: true, force: true });
  }

  for (const { file, source } of filesToWrite) {
    const outputFile = path.resolve(rootDir, ...file.split("/"));
    await fs.mkdir(path.dirname(outputFile), { recursive: true });
    await fs.writeFile(outputFile, source, "utf-8");
  }

  try {
    await fs.writeFile(manifestFile, prepared.manifest, "utf-8");
  } catch (error) {
    await fs.rm(manifestFile, { force: true }).catch(() => {});
    throw error;
  }
}

export function createGeneratedTypesSource(): string {
  return [
    "/* This file is generated by evjs. Do not edit it directly. */",
    'declare module "evjs:generated/*";',
    'declare module "*.css";',
    'declare module "*.less";',
    'declare module "*.scss";',
    'declare module "*.sass";',
    'declare module "*.json";',
    'declare module "*.svg";',
    'declare module "*.png";',
    'declare module "*.jpg";',
    'declare module "*.jpeg";',
    'declare module "*.gif";',
    'declare module "*.webp";',
    'declare module "*.avif";',
    "",
  ].join("\n");
}

export function stringifyGeneratedJson(value: unknown): string {
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) {
    throw new Error("[evjs] Generated IR JSON value is not serializable.");
  }
  return `${serialized}\n`;
}

export function toGeneratedIRImagePath(
  rootDir: string,
  absoluteFile: string,
): string {
  const relative = toPosixPath(path.relative(rootDir, absoluteFile));
  assertGeneratedIRImagePath(relative);
  return relative;
}

/** Compact index for inspecting linked generated artifacts and plan entries. */
export function createManifestView(plan: BuildPlan, graph: CoreGraph): unknown {
  return {
    version: 1,
    buildId: plan.buildId,
    mode: plan.mode,
    distDir: plan.distDir,
    output: plan.output,
    resolve: plan.resolve,
    graph,
    generated: plan.generated,
    entries: plan.entries,
    html: plan.html,
    server: plan.server,
    runtime: plan.runtime,
  };
}

function isDescendantOfAny(
  relativePath: string,
  ancestors: ReadonlySet<string>,
): boolean {
  if (ancestors.size === 0) return false;
  let slash = relativePath.indexOf("/");
  while (slash !== -1) {
    if (ancestors.has(relativePath.slice(0, slash))) return true;
    slash = relativePath.indexOf("/", slash + 1);
  }
  return false;
}

async function collectExistingIRTree(
  currentDir: string,
  relativePrefix: string,
  files: Set<string>,
  dirs: Set<string>,
  nonRegularEntries: Set<string>,
): Promise<void> {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const relativePath = relativePrefix
      ? `${relativePrefix}/${entry.name}`
      : entry.name;
    if (entry.isSymbolicLink()) {
      nonRegularEntries.add(relativePath);
    } else if (entry.isDirectory()) {
      dirs.add(relativePath);
      await collectExistingIRTree(
        path.join(currentDir, entry.name),
        relativePath,
        files,
        dirs,
        nonRegularEntries,
      );
    } else if (entry.isFile()) {
      files.add(relativePath);
    } else {
      nonRegularEntries.add(relativePath);
    }
  }
}

function assertGeneratedIRImagePath(file: string): void {
  if (
    file === "" ||
    file === "." ||
    file.includes("\\") ||
    path.posix.isAbsolute(file) ||
    path.posix.normalize(file) !== file ||
    file === ".." ||
    file.startsWith("../")
  ) {
    throw new Error(
      `[evjs] Generated IR image path ${JSON.stringify(file)} must be a normalized portable path inside .ev.`,
    );
  }
}

function validateGeneratedIRImage(
  rootDir: string,
  image: GeneratedIRImage,
): { files: GeneratedIRImageFile[]; manifest: string } {
  if (!image || typeof image !== "object") {
    throw new TypeError("[evjs] Generated IR image must be an object.");
  }
  if (!Array.isArray(image.files)) {
    throw new TypeError("[evjs] Generated IR image files must be an array.");
  }
  if (typeof image.manifest !== "string") {
    throw new TypeError("[evjs] Generated IR image manifest must be a string.");
  }

  const seen = new Set<string>();
  const files = image.files.map((entry, index) => {
    if (!entry || typeof entry !== "object") {
      throw new TypeError(
        `[evjs] Generated IR image files[${index}] must be an object.`,
      );
    }
    const { file, source } = entry;
    if (typeof file !== "string" || typeof source !== "string") {
      throw new TypeError(
        `[evjs] Generated IR image files[${index}] must contain string file and source fields.`,
      );
    }
    assertGeneratedIRImagePath(file);
    if (file === GENERATED_IR_MANIFEST) {
      throw new Error(
        `[evjs] Generated IR image files must not contain reserved ${GENERATED_IR_MANIFEST}; provide it through image.manifest.`,
      );
    }
    if (seen.has(file)) {
      throw new Error(
        `[evjs] Generated IR image contains duplicate "${file}".`,
      );
    }
    seen.add(file);
    const absoluteFile = path.resolve(rootDir, ...file.split("/"));
    const relativeToRoot = path.relative(rootDir, absoluteFile);
    if (relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) {
      throw new Error(
        `[evjs] Generated IR image path ${JSON.stringify(file)} escapes .ev.`,
      );
    }
    return { file, source };
  });

  files.sort((left, right) => left.file.localeCompare(right.file));
  return { files, manifest: image.manifest };
}
