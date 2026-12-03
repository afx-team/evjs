import { randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BuildPlan } from "@evjs/shared/manifest";
import type { BundlerBuildFacts } from "../bundler/contracts.js";
import type { GeneratedIRImage } from "../generated-ir/generated-contributions.js";
import { snapshotOwnedOutputFile } from "../output/owned-file-output.js";
import type { PreparedDevRevision } from "./revision.js";

export interface DevSpaPageChange {
  readonly entryName: string;
  readonly generatedIR: GeneratedIRImage;
  readonly marker: string;
}

// These fields describe browser routing. Everything else must stay equivalent
// for the lifetime of the existing compiler and request runtime.
function compilerPlan(plan: BuildPlan) {
  return {
    ...plan,
    entries: plan.entries.map((entry) =>
      entry.metadata?.type === "pages-app"
        ? { ...entry, metadata: { ...entry.metadata, routes: undefined } }
        : entry,
    ),
    dev: { ...plan.dev, clientRoutes: undefined },
    generated: { ...plan.generated, coreGraphHash: undefined },
  };
}

function sessionConfig<T>(revision: PreparedDevRevision<T>) {
  return {
    ...revision.config,
    routing: {
      ...revision.config.routing,
      routes: undefined,
      metadata: undefined,
      dependencies: undefined,
    },
  };
}

export function selectDevSpaPageChange<T>(
  previous: PreparedDevRevision<T>,
  next: PreparedDevRevision<T>,
): DevSpaPageChange | undefined {
  if (
    !next.bundler.capabilities.dev?.spaPageChanges ||
    next.bundler !== previous.bundler ||
    next.opaqueFingerprint !== previous.opaqueFingerprint ||
    [previous, next].some(
      (revision) =>
        revision.config.routing?.mode !== "spa" ||
        revision.config.plugins.length > 0 ||
        revision.graph.serverFunctions.length > 0 ||
        Object.values(revision.graph.pages).some(
          (page) => page.render !== "csr",
        ),
    ) ||
    !isDeepStrictEqual(sessionConfig(previous), sessionConfig(next)) ||
    !isDeepStrictEqual(compilerPlan(previous.plan), compilerPlan(next.plan))
  )
    return;
  const clients = next.plan.entries.filter(
    (entry) => entry.environment === "client",
  );
  const entry = clients[0];
  if (clients.length !== 1 || entry?.kind !== "app-client") return;
  const file = path.posix.relative("./.ev", entry.import);
  const unchangedModules = (image: GeneratedIRImage) =>
    image.files.filter(
      (leaf) =>
        leaf.file !== file &&
        !["framework/build-plan.json", "framework/core-graph.json"].includes(
          leaf.file,
        ),
    );
  if (
    !isDeepStrictEqual(
      unchangedModules(previous.generatedIR),
      unchangedModules(next.generatedIR),
    )
  )
    return;
  const source = next.generatedIR.files.find(
    (leaf) => leaf.file === file,
  )?.source;
  if (
    !source ||
    previous.generatedIR.files.some(
      (leaf) => leaf.file === file && leaf.source === source,
    )
  )
    return;
  const marker = `evjs-page-revision-${randomUUID()}`;
  return {
    marker,
    entryName: entry.name,
    generatedIR: {
      ...next.generatedIR,
      files: next.generatedIR.files.map((leaf) =>
        leaf.file === file
          ? {
              ...leaf,
              source: `${leaf.source}\nexport const __evjsPageRevision = ${JSON.stringify(marker)};\n`,
            }
          : leaf,
      ),
    },
  };
}

/** Check the compiled entry while the adapter holds its client output queue. */
export async function hasCompiledSpaPageChange(
  clientDir: string,
  facts: BundlerBuildFacts,
  change: DevSpaPageChange,
) {
  for (const asset of facts.clientEntryAssets?.[change.entryName]?.js ?? []) {
    const snapshot = await snapshotOwnedOutputFile(
      clientDir,
      path.resolve(clientDir, asset),
      "Dev SPA client entry",
    );
    if (snapshot.contents?.includes(change.marker)) return true;
  }
  return false;
}
