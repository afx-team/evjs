import { createHash } from "node:crypto";
import path from "node:path";
import { assertStaticJsonValue } from "@evjs/shared/_internal/static-json";
import type {
  ApplicationWrapperSlotPlanItem,
  BuildEntry,
  BuildPlan,
  ClientEntrySlotPlanItem,
  ContributionRuntime,
  ContributionTarget,
  CoreGraph,
  EntryContributionPosition,
  FrameworkSlotName,
  FrameworkSlotPlanItem,
  GeneratedEntryPlan,
  GeneratedFrameworkPlan,
  GeneratedImportEdgePlan,
  GeneratedModulePlan,
  GeneratedScope,
  HtmlTagName,
  HtmlTagPlacement,
  HtmlTagSlotPlanItem,
  PageWrapperSlotPlanItem,
  ServerEntrySlotPlanItem,
} from "@evjs/shared/manifest";
import { assertPluginId } from "@evjs/shared/manifest";
import type { ResolvedFrameworkConfig } from "../../../config/index.js";
import type {
  EmitApi,
  FrameworkSlot,
  FrameworkSlotInput,
  GeneratedModuleRef,
  HtmlDocument,
  HtmlDocumentInfo,
  Plugin,
  PluginEmitIRContext,
  PluginSetupContext,
} from "../../../plugin/index.js";
import {
  type InternalPluginEmitIRContext,
  pluginEmitIRScopeFactory,
  type ScopedPluginEmitIRContext,
} from "../../../plugin/internal.js";
import {
  reserveUniquePortableArtifactPath,
  sanitizePortableArtifactPathSegment,
} from "../output/portable-artifact-path.js";
import { createPluginConfigView } from "../plugins/lifecycle.js";
import {
  cloneJson,
  createFrameworkView,
  findFrameworkEntry,
} from "./framework-view.js";
import { normalizeClientModuleReference } from "./module-references.js";
import {
  createGeneratedTypesSource,
  createManifestView,
  GENERATED_IR_DIR,
  GENERATED_IR_MANIFEST,
  GENERATED_IR_TYPES,
  type GeneratedIRImage,
  type GeneratedIRImageFile,
  publishFrameworkIR,
  stringifyGeneratedJson,
  toGeneratedIRImagePath,
} from "./publish.js";
import {
  API_CLIENT_FILE,
  API_CLIENT_MODULE,
  createApiClientSource,
} from "./sources/api-client-source.js";
import { applyApplicationWrapperContributions } from "./sources/application-wrapper-contribution.js";
import { createOriginalClientEntryFacadeSource } from "./sources/client-entry-source.js";
import {
  createEntrySource,
  getMatchingClientEntrySlots,
  getSlotItems,
  getSlotItemsFromGenerated,
  targetMatchesEntry,
  toGeneratedImportSpecifier,
  withGeneratedHeader,
} from "./sources/entry-sources.js";
import { applyPageWrapperContributions } from "./sources/page-wrapper-contribution.js";
import {
  createServerFunctionTransportSource,
  needsServerFunctionTransport,
  SERVER_FUNCTION_TRANSPORT_FILE,
} from "./sources/server-function-transport-source.js";

export { createFrameworkView } from "./framework-view.js";
export {
  GENERATED_IR_DIR,
  GENERATED_IR_MANIFEST,
  GENERATED_IR_TYPES,
  type GeneratedIRImage,
  type GeneratedIRImageFile,
  publishFrameworkIR,
} from "./publish.js";

const generatedModuleRefSymbol = Symbol.for("evjs.generated.module.ref");
const FRAMEWORK_SLOT_NAMES = [
  "client.entry",
  "server.entry",
  "application.wrapper",
  "page.wrapper",
  "server.request.middleware",
  "html.tag",
  "resolve.alias",
  "resolve.external",
] as const satisfies readonly FrameworkSlotName[];
const ENTRY_POSITIONS = [
  "polyfill",
  "before-main-imports",
  "after-main-imports",
  "before-main",
  "after-main",
] as const satisfies readonly EntryContributionPosition[];
const CONTRIBUTION_RUNTIMES = [
  "client",
  "server",
  "all",
] as const satisfies readonly ContributionRuntime[];
const CLIENT_ENTRY_RUNTIMES = ["client"] as const;
const CLIENT_ENTRY_MODES = ["import", "replace"] as const;
const SERVER_ENTRY_MODES = ["import", "replace", "create"] as const;
const HTML_TAG_NAMES = [
  "meta",
  "link",
  "script",
  "style",
] as const satisfies readonly HtmlTagName[];
const HTML_TAG_PLACEMENTS = [
  "head-prepend",
  "head-append",
  "body-prepend",
  "body-append",
] as const satisfies readonly HtmlTagPlacement[];
const SUPPORTED_GENERATED_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".css",
  ".less",
  ".json",
]);

type GeneratedSource =
  | string
  | ((helpers: {
      importOf(ref: GeneratedModuleRef): string;
      importFile(file: string): string;
    }) => string);

interface InternalGeneratedModule {
  key: string;
  id: string;
  pluginId: string;
  scope: GeneratedScope;
  source: GeneratedSource;
  resolvedSource?: string;
  extension: string;
  file: string;
  absoluteFile: string;
  specifier: string;
}

interface InternalImportEdgeInput {
  from: string;
  kind: GeneratedImportEdgePlan["kind"];
  specifier?: string;
}

interface InternalGeneratedModuleRef {
  readonly __evGeneratedModuleRef: typeof generatedModuleRefSymbol;
  readonly key: string;
}

type PageServerEntrySlotPlanItem = Exclude<
  ServerEntrySlotPlanItem,
  { mode: "create" }
>;

type TargetedSlotPlanItem =
  | ClientEntrySlotPlanItem
  | PageServerEntrySlotPlanItem
  | ApplicationWrapperSlotPlanItem
  | PageWrapperSlotPlanItem
  | HtmlTagSlotPlanItem;

export type PluginIRPreparationContext<TBundlerCfg> =
  PluginSetupContext<TBundlerCfg> &
    Pick<PluginEmitIRContext<TBundlerCfg>, "addSemanticWatchFile">;

export interface PrepareFrameworkIROptions<TBundlerCfg> {
  cwd: string;
  mode: "development" | "production";
  config: ResolvedFrameworkConfig<TBundlerCfg>;
  graph: CoreGraph;
  plan: BuildPlan;
  plugins: Plugin<TBundlerCfg>[];
  pluginContext: PluginIRPreparationContext<TBundlerCfg>;
  includeFrameworkSnapshots?: boolean;
}

interface MaterializeFrameworkIROptions<TBundlerCfg>
  extends PrepareFrameworkIROptions<TBundlerCfg> {
  write?: boolean;
}

export interface PreparedFrameworkIR {
  readonly plan: BuildPlan;
  readonly image: GeneratedIRImage;
  readonly pluginStates: ReadonlyMap<string, unknown>;
}

/**
 * Collect deterministic plugin contributions against an immutable view of the
 * same pre-contribution graph and plan, then apply the resolved slots to a
 * cloned BuildPlan. Physical `.ev` files are written only after module refs,
 * targets, and entry identities have been resolved and validated.
 */
export async function materializeFrameworkIR<TBundlerCfg>(
  options: MaterializeFrameworkIROptions<TBundlerCfg>,
): Promise<BuildPlan> {
  const prepared = await prepareFrameworkIR(options);
  if (options.write ?? true) {
    await publishFrameworkIR(options.cwd, prepared.image);
  }
  return prepared.plan;
}

/**
 * Resolve and validate one complete framework IR image without touching the
 * filesystem. Dev orchestration can retain the returned image until the old
 * immutable session has stopped, then publish it explicitly.
 */
export async function prepareFrameworkIR<TBundlerCfg>(
  options: PrepareFrameworkIROptions<TBundlerCfg>,
): Promise<PreparedFrameworkIR> {
  const plan = cloneJson(options.plan);
  const collector = new ContributionCollector({
    cwd: options.cwd,
    mode: options.mode,
    config: options.config,
    graph: options.graph,
    plan,
    plugins: options.plugins,
    pluginContext: options.pluginContext,
  });

  for (const plugin of options.plugins) {
    await collector.run(plugin);
  }
  collector.validateTargets();

  // Wrapper slots mutate entry metadata consumed by emit.entryFacade source
  // factories, so project them before resolving any generated module source.
  const slotProjection = collector.toSlotProjection();
  for (const slot of slotProjection.slots) {
    if (slot.slot !== "server.entry" || slot.mode !== "create") continue;
    plan.entries.push({
      name: slot.entryName,
      import: slot.module,
      environment: "server",
      runtime: "node",
      phase: "runtime",
      kind: "runtime",
    });
  }
  applyApplicationWrapperContributions(plan, slotProjection);
  applyPageWrapperContributions(plan, options.graph, slotProjection);
  collector.resolveModuleSources();
  const includeFrameworkSnapshots = options.includeFrameworkSnapshots ?? false;
  const generated = collector.toGeneratedPlan(includeFrameworkSnapshots);
  applyResolveContributions(plan, generated);
  ensureServerEntryForMiddlewareContributions(plan, generated);
  assertUniqueBuildEntryNames(plan.entries);
  plan.generated = generated;
  const bundleCoreJs =
    options.mode === "production" &&
    options.config.target !== undefined &&
    options.config.polyfill?.coreJs === "bundled";
  const entries = createGeneratedEntryPlans(plan, generated, bundleCoreJs);
  generated.entries = entries;
  rewritePlanEntriesToGeneratedFiles(plan, entries);

  const image = renderGeneratedIRImage(
    options.cwd,
    options.graph,
    plan,
    collector.modules,
    generated,
    bundleCoreJs,
    includeFrameworkSnapshots,
  );
  return { plan, image, pluginStates: collector.toPluginStates() };
}

export function applyHtmlTagContributions(
  doc: HtmlDocument,
  html: Pick<HtmlDocumentInfo, "applicationId" | "owner">,
  plan: BuildPlan,
): void {
  const tags = getSlotItems<HtmlTagSlotPlanItem>(plan, "html.tag").filter(
    (item) => targetMatchesHtml(item.target, html),
  );
  for (const tag of tags) {
    const element = doc.createElement(tag.tag);
    for (const [name, value] of Object.entries(tag.attrs ?? {})) {
      if (value === false) continue;
      element.setAttribute(name, value === true ? "" : value);
    }
    if (tag.children !== undefined) {
      element.textContent = tag.children;
    }

    const parent = tag.placement.startsWith("head") ? doc.head : doc.body;
    if (!parent) continue;
    if (tag.placement.endsWith("prepend")) {
      parent.prepend(element);
    } else {
      parent.append(element);
    }
  }
}

/**
 * Build-local linker for generated modules and framework slots. Contribution
 * ids are unique per plugin and emission scope across modules and slots, refs
 * cannot escape their build, and target validation distinguishes semantic
 * graph nodes from the entries and Documents materialized for them.
 */
class ContributionCollector<TBundlerCfg> {
  readonly modules: InternalGeneratedModule[] = [];
  private readonly slots: FrameworkSlotPlanItem[] = [];
  private readonly importEdges: GeneratedImportEdgePlan[] = [];
  private readonly seenImportEdges = new Set<string>();
  private readonly refs = new Map<string, InternalGeneratedModule>();
  private readonly seenKeys = new Map<string, string>();
  private readonly usedGeneratedModulePathKeys = new Set<string>();
  private readonly pluginStates = new Map<string, unknown>();
  private readonly completedPluginIds = new Set<string>();
  private readonly installedPluginIds: ReadonlySet<string>;
  private readonly addSemanticWatchFile: (file: string) => void;

  constructor(
    private readonly options: {
      cwd: string;
      mode: "development" | "production";
      config: ResolvedFrameworkConfig<TBundlerCfg>;
      graph: CoreGraph;
      plan: BuildPlan;
      plugins: readonly Plugin<TBundlerCfg>[];
      pluginContext: PluginIRPreparationContext<TBundlerCfg>;
    },
  ) {
    const { pluginContext } = options;
    const watchFile =
      pluginContext.addSemanticWatchFile ?? pluginContext.addWatchFile;
    this.addSemanticWatchFile = (file) => watchFile.call(pluginContext, file);
    const installed = new Set<string>();
    for (const plugin of options.plugins) installed.add(plugin.id);
    for (const plugin of options.config?.plugins ?? [])
      installed.add(plugin.id);
    this.installedPluginIds = installed;
  }

  async run(plugin: Plugin<TBundlerCfg>): Promise<void> {
    const pluginId = plugin.id;
    assertPluginId(pluginId, "plugin id");
    if (!plugin.emitIR) {
      this.completedPluginIds.add(pluginId);
      return;
    }
    let active = true;
    const isActive = () => active;
    const emit = this.createEmitApi(pluginId, undefined, isActive);
    const { irState: _ignoredIRState, ...baseContext } =
      this.options.pluginContext;
    const context: InternalPluginEmitIRContext<TBundlerCfg> = Object.freeze({
      ...baseContext,
      addSemanticWatchFile: this.addSemanticWatchFile,
      mode: this.options.mode,
      cwd: this.options.cwd,
      config: createPluginConfigView(this.options.config),
      hasPlugin: (id: string) => this.installedPluginIds.has(id),
      getPluginIRState: <TState = unknown>(targetPluginId: string) =>
        this.readPluginState<TState>(pluginId, targetPluginId),
      framework: createFrameworkView(this.options.graph, this.options.plan),
      emit,
      slot: <K extends FrameworkSlotName>(name: K) =>
        this.createSlot(pluginId, name),
      [pluginEmitIRScopeFactory]: (namespace: string) =>
        this.createScopedEmitContext(pluginId, namespace, isActive),
    });
    try {
      await plugin.emitIR(context);
    } catch (error) {
      this.pluginStates.delete(pluginId);
      throw error;
    } finally {
      active = false;
    }
    this.completedPluginIds.add(pluginId);
  }

  toPluginStates(): ReadonlyMap<string, unknown> {
    return new Map(this.pluginStates);
  }

  private readPluginState<TState>(
    readerPluginId: string,
    targetPluginId: string,
  ): TState | undefined {
    if (
      targetPluginId !== readerPluginId &&
      this.installedPluginIds.has(targetPluginId) &&
      !this.completedPluginIds.has(targetPluginId)
    ) {
      throw new Error(
        `[evjs] Plugin "${readerPluginId}" read IR state of "${targetPluginId}" before "${targetPluginId}" ran emitIR(). Declare "${targetPluginId}" in dependencies or optionalDependencies.`,
      );
    }
    return this.pluginStates.get(targetPluginId) as TState | undefined;
  }

  resolveModuleSources(): void {
    for (const module of this.modules) {
      module.resolvedSource =
        typeof module.source === "function"
          ? module.source({
              importOf: (ref) =>
                this.importOf(ref, {
                  from: module.key,
                  kind: "module-import",
                  specifier: this.importSpecifierFromGeneratedFile(
                    ref,
                    module.absoluteFile,
                  ),
                }),
              importFile: (file) =>
                toGeneratedImportSpecifier(
                  this.options.cwd,
                  module.absoluteFile,
                  file,
                ),
            })
          : module.source;
    }
  }

  validateTargets(): void {
    for (const module of this.modules) {
      if (
        module.scope.kind === "page" &&
        !Object.hasOwn(this.options.graph.pages, module.scope.pageId)
      ) {
        throw new Error(
          `[evjs] Plugin "${module.pluginId}" generated module "${module.id}" targets unknown page "${module.scope.pageId}".`,
        );
      }
    }

    const serverEntryReplacements = new Map<
      string,
      PageServerEntrySlotPlanItem
    >();
    for (const slot of this.slots) {
      if (!isTargetedSlotPlanItem(slot) || !slot.target) continue;
      const target = slot.target;
      this.validateKnownTarget(slot);

      if (slot.slot === "server.entry") {
        const pageId = slot.target.pageId;
        const matches = this.options.plan.entries.filter(
          (entry) =>
            entry.environment === "server" &&
            entry.kind === "page-server" &&
            targetMatchesEntry(target, entry),
        );
        if (matches.length === 0) {
          throw new Error(
            `[evjs] Plugin "${slot.pluginId}" server.entry contribution "${slot.id}" targets page "${pageId}", but no server page entry matches that target.`,
          );
        }
        if (matches.length > 1) {
          throw new Error(
            `[evjs] Plugin "${slot.pluginId}" server.entry contribution "${slot.id}" targets page "${pageId}", but multiple server page entries match that target: ${matches
              .map((entry) => `"${entry.name}"`)
              .join(", ")}.`,
          );
        }
        const entry = matches[0];
        if (slot.mode === "replace") {
          const previous = serverEntryReplacements.get(entry.name);
          if (previous) {
            throw new Error(
              `[evjs] Server page entry "${entry.name}" has multiple replacement server.entry contributions: ${previous.key}, ${slot.key}.`,
            );
          }
          serverEntryReplacements.set(entry.name, slot);
        }
      }

      if (
        slot.slot === "client.entry" &&
        !this.options.plan.entries.some(
          (entry) =>
            entry.environment === "client" && targetMatchesEntry(target, entry),
        )
      ) {
        if (target.kind === "application") {
          const application = target.applicationId
            ? `application "${target.applicationId}"`
            : "an application";
          throw new Error(
            `[evjs] Plugin "${slot.pluginId}" ${slot.slot} contribution "${slot.id}" targets ${application}, but no client entry matches that target.`,
          );
        }
        const pageId = target.pageId;
        const route = this.options.graph.routes.find(
          (candidate) =>
            candidate.target.kind === "page" &&
            candidate.target.pageId === pageId,
        );
        const sharedOwner = route?.applicationId
          ? ` It is served by shared SPA application "${route.applicationId}".`
          : "";
        throw new Error(
          `[evjs] Plugin "${slot.pluginId}" ${slot.slot} contribution "${slot.id}" targets semantic page "${pageId}", but that page does not own a client entry.${sharedOwner} Target the owning application; page-module and route-runtime facets are not available in this contribution slot.`,
        );
      }

      if (
        slot.slot === "html.tag" &&
        ![
          ...this.options.plan.html.map((document) => document.owner),
          ...(this.options.plan.server.documents ?? []).map((document) => ({
            appId: document.applicationId,
            pageId: document.pageId,
          })),
        ].some((owner) => targetMatchesHtmlOwner(target, owner))
      ) {
        if (target.kind === "application") {
          const application = target.applicationId
            ? `application "${target.applicationId}"`
            : "an application";
          throw new Error(
            `[evjs] Plugin "${slot.pluginId}" html.tag contribution "${slot.id}" targets ${application}, but no Document matches that target.`,
          );
        }
        const pageId = target.pageId;
        const route = this.options.graph.routes.find(
          (candidate) =>
            candidate.target.kind === "page" &&
            candidate.target.pageId === pageId,
        );
        const sharedOwner = route?.applicationId
          ? ` It shares the Document owned by SPA application "${route.applicationId}".`
          : "";
        throw new Error(
          `[evjs] Plugin "${slot.pluginId}" html.tag contribution "${slot.id}" targets semantic page "${pageId}", but that page does not own a Document.${sharedOwner} Target the owning application; route-aware head facets are not available in this contribution slot.`,
        );
      }
    }
  }

  private validateKnownTarget(slot: TargetedSlotPlanItem): void {
    const target = slot.target;
    if (!target) return;
    if (target.kind === "page") {
      if (Object.hasOwn(this.options.graph.pages, target.pageId)) return;
      throw new Error(
        `[evjs] Plugin "${slot.pluginId}" ${slot.slot} contribution "${slot.id}" targets unknown page "${target.pageId}".`,
      );
    }
    if (
      target.applicationId === undefined ||
      Object.hasOwn(this.options.graph.applications, target.applicationId)
    ) {
      return;
    }
    throw new Error(
      `[evjs] Plugin "${slot.pluginId}" ${slot.slot} contribution "${slot.id}" targets unknown application "${target.applicationId}".`,
    );
  }

  toGeneratedPlan(includeFrameworkSnapshots = false): GeneratedFrameworkPlan {
    return {
      version: 1,
      rootDir: `./${GENERATED_IR_DIR}`,
      entriesDir: `./${GENERATED_IR_DIR}/entries`,
      frameworkDir: `./${GENERATED_IR_DIR}/framework`,
      pluginsDir: `./${GENERATED_IR_DIR}/plugins`,
      frameworkFiles: createGeneratedFrameworkFiles(
        this.options.plan,
        includeFrameworkSnapshots,
      ),
      modules: this.modules.map(toGeneratedModulePlan),
      slots: this.slots,
      importEdges: this.importEdges,
      entries: [],
      coreGraphHash: hashStableValue(this.options.graph),
    };
  }

  toSlotProjection(): Pick<GeneratedFrameworkPlan, "slots"> {
    return { slots: this.slots };
  }

  private createScopedEmitContext(
    pluginId: string,
    namespace: string,
    isActive: () => boolean,
  ): ScopedPluginEmitIRContext {
    return Object.freeze({
      emit: this.createEmitApi(pluginId, namespace, isActive),
      slot: <K extends FrameworkSlotName>(name: K) =>
        this.createSlot(pluginId, name, namespace),
    });
  }

  private createEmitApi(
    pluginId: string,
    namespace?: string,
    isActive: () => boolean = () => true,
  ): EmitApi {
    const emit: EmitApi = {
      state: (value) => {
        if (!isActive()) {
          throw new Error(
            `[evjs] Plugin "${pluginId}" cannot call emit.state() after emitIR() has completed.`,
          );
        }
        if (this.pluginStates.has(pluginId)) {
          throw new Error(
            `[evjs] Plugin "${pluginId}" already called emit.state() in this emitIR pass. Combine all revision state into a single emit.state(value) call.`,
          );
        }
        this.pluginStates.set(pluginId, value);
      },
      moduleReference: (input) => {
        const id = validateContributionId(input.id, pluginId);
        this.reserveKey(pluginId, id, "module reference", namespace);
        const reference = normalizeClientModuleReference(
          this.options.cwd,
          pluginId,
          input,
        );
        this.options.plan.clientModuleReferences ??= [];
        const references = this.options.plan.clientModuleReferences;
        if (references.some((item) => item.resource === reference.resource)) {
          throw new Error(
            `[evjs] Source module "${reference.resource}" has multiple module reference contributions.`,
          );
        }
        references.push(reference);
        this.addSemanticWatchFile(reference.resource);
      },
      module: (input) => {
        const id = validateContributionId(input.id, pluginId);
        return this.emitGeneratedModule(
          pluginId,
          {
            id,
            scope: input.scope,
            source: input.source,
            extension: input.extension ?? ".ts",
            keyKind: "generated module",
          },
          namespace,
        );
      },
      data: (input) => {
        const id = validateContributionId(input.id, pluginId);
        assertStaticJsonValue(
          input.value,
          `Plugin "${pluginId}" generated data "${id}" value`,
        );
        const source = `${JSON.stringify(input.value, null, 2)}\n`;
        return this.emitGeneratedModule(
          pluginId,
          {
            id,
            scope: input.scope,
            source,
            extension: ".json",
            keyKind: "generated data",
          },
          namespace,
        );
      },
      entryFacade: (input) => {
        const id = validateContributionId(input.id, pluginId);
        const entry = findFrameworkEntry(
          this.options.plan,
          input.entry,
          pluginId,
          id,
        );
        if (entry.environment !== "client") {
          throw new Error(
            `[evjs] Plugin "${pluginId}" entry facade "${id}" can only target client entries.`,
          );
        }
        if (input.autoStart === false && entry.metadata?.type !== "pages-app") {
          throw new Error(
            `[evjs] Plugin "${pluginId}" entry facade "${id}" can disable autoStart only for a generated SPA Application entry.`,
          );
        }
        return this.emitGeneratedModule(
          pluginId,
          {
            id,
            scope: input.scope ?? generatedScopeForEntry(entry),
            source: ({ importFile }) =>
              createOriginalClientEntryFacadeSource(entry, importFile, {
                buildId: this.options.plan.buildId,
                autoStart: input.autoStart,
                serverFunctionTransport: needsServerFunctionTransport(
                  this.options.plan,
                )
                  ? importFile(SERVER_FUNCTION_TRANSPORT_FILE)
                  : undefined,
                bundleCoreJs:
                  this.options.mode === "production" &&
                  this.options.config.target !== undefined &&
                  this.options.config.polyfill?.coreJs === "bundled",
              }),
            extension: ".ts",
            keyKind: "entry facade",
          },
          namespace,
        );
      },
      importOf: (ref) =>
        this.importOf(ref, {
          from: pluginId,
          kind: "plugin-import-helper",
        }),
    };
    return Object.freeze(emit);
  }

  private emitGeneratedModule(
    pluginId: string,
    input: {
      id: string;
      scope: GeneratedScope;
      source: GeneratedSource;
      extension: string;
      keyKind: string;
    },
    namespace?: string,
  ): GeneratedModuleRef {
    if (!SUPPORTED_GENERATED_EXTENSIONS.has(input.extension)) {
      throw new Error(
        `[evjs] Plugin "${pluginId}" generated module "${input.id}" uses unsupported extension "${input.extension}".`,
      );
    }
    const scope = snapshotGeneratedScope(pluginId, input.id, input.scope);
    const key = this.reserveKey(pluginId, input.id, input.keyKind, namespace);
    const module = this.createGeneratedModule({
      pluginId,
      id: input.id,
      key,
      scope,
      source: input.source,
      extension: input.extension,
    });
    this.modules.push(module);
    this.refs.set(key, module);
    return Object.freeze({
      __evGeneratedModuleRef: generatedModuleRefSymbol,
      key,
    }) as unknown as GeneratedModuleRef;
  }

  private createSlot<K extends FrameworkSlotName>(
    pluginId: string,
    name: K,
    namespace?: string,
  ): FrameworkSlot<K> {
    validateEnum(name, FRAMEWORK_SLOT_NAMES, `Plugin "${pluginId}" slot name`);
    const slot = {
      add: (input: FrameworkSlotInput<K>) => {
        assertRecord(input, `Plugin "${pluginId}" ${name} contribution`);
        const normalized = this.normalizeSlotInput(
          pluginId,
          name,
          input,
          namespace,
        );
        this.slots.push(normalized);
        if (
          normalized.slot === "server.entry" &&
          normalized.mode === "create"
        ) {
          return normalized.entryName;
        }
      },
    };
    return Object.freeze(slot) as FrameworkSlot<K>;
  }

  private normalizeSlotInput<K extends FrameworkSlotName>(
    pluginId: string,
    name: K,
    input: FrameworkSlotInput<K>,
    namespace?: string,
  ): FrameworkSlotPlanItem {
    const base = this.createSlotBase(pluginId, input, namespace);
    switch (name) {
      case "client.entry": {
        const item = input as FrameworkSlotInput<"client.entry">;
        assertGeneratedModuleOrString(pluginId, item.id, item.module);
        return {
          ...base,
          slot: name,
          module: this.resolveModuleValue(
            item.module,
            {
              from: base.key,
              kind: "slot-module",
            },
            "file",
          ),
          position: validateEnum(
            item.position,
            ENTRY_POSITIONS,
            `${base.key}.position`,
          ),
          runtime: validateEnum(
            item.runtime ?? "client",
            CLIENT_ENTRY_RUNTIMES,
            `${base.key}.runtime`,
          ),
          mode: validateEnum(
            item.mode ?? "import",
            CLIENT_ENTRY_MODES,
            `${base.key}.mode`,
          ),
          ...(item.target
            ? { target: validateContributionTarget(item.target) }
            : {}),
        };
      }
      case "server.entry": {
        const item = input as FrameworkSlotInput<"server.entry">;
        assertGeneratedModuleOrString(pluginId, item.id, item.module);
        const mode = validateEnum(
          item.mode ?? "import",
          SERVER_ENTRY_MODES,
          `${base.key}.mode`,
        );
        const module = this.resolveModuleValue(
          item.module,
          { from: base.key, kind: "slot-module" },
          "file",
        );
        if (mode === "create") {
          if (item.target !== undefined || item.position !== undefined) {
            throw new Error(
              `[evjs] ${base.key}: server.entry mode "create" cannot declare target or position.`,
            );
          }
          return {
            ...base,
            slot: name,
            module,
            mode,
            entryName: `plugin-${base.key.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
          };
        }
        return {
          ...base,
          slot: name,
          module,
          position:
            mode === "replace" && item.position === undefined
              ? "before-main"
              : validateEnum(
                  item.position,
                  ENTRY_POSITIONS,
                  `${base.key}.position`,
                ),
          target: validateServerEntryTarget(item.target),
          mode,
        };
      }
      case "application.wrapper": {
        const item = input as FrameworkSlotInput<"application.wrapper">;
        assertGeneratedModuleOrString(pluginId, item.id, item.module);
        return {
          ...base,
          slot: name,
          module: this.resolveModuleValue(
            item.module,
            {
              from: base.key,
              kind: "slot-module",
            },
            "file",
          ),
          ...(item.target
            ? { target: validateApplicationContributionTarget(item.target) }
            : {}),
        };
      }
      case "page.wrapper": {
        const item = input as FrameworkSlotInput<"page.wrapper">;
        assertGeneratedModuleOrString(pluginId, item.id, item.module);
        return {
          ...base,
          slot: name,
          module: this.resolveModuleValue(
            item.module,
            {
              from: base.key,
              kind: "slot-module",
            },
            "file",
          ),
          runtime: validateEnum(
            item.runtime ?? "all",
            CONTRIBUTION_RUNTIMES,
            `${base.key}.runtime`,
          ),
          ...(item.target
            ? { target: validateContributionTarget(item.target) }
            : {}),
        };
      }
      case "server.request.middleware": {
        const item = input as FrameworkSlotInput<"server.request.middleware">;
        assertGeneratedModuleOrString(pluginId, item.id, item.module);
        return {
          ...base,
          slot: name,
          module: this.resolveModuleValue(
            item.module,
            {
              from: base.key,
              kind: "slot-module",
            },
            "file",
          ),
        };
      }
      case "html.tag": {
        const item = input as FrameworkSlotInput<"html.tag">;
        return {
          ...base,
          slot: name,
          tag: validateEnum(item.tag, HTML_TAG_NAMES, `${base.key}.tag`),
          placement: validateEnum(
            item.placement,
            HTML_TAG_PLACEMENTS,
            `${base.key}.placement`,
          ),
          ...(item.attrs
            ? { attrs: validateHtmlAttrs(item.attrs, `${base.key}.attrs`) }
            : {}),
          ...(item.children !== undefined
            ? {
                children: validateRawString(
                  item.children,
                  `${base.key}.children`,
                ),
              }
            : {}),
          ...(item.target
            ? { target: validateContributionTarget(item.target) }
            : {}),
        };
      }
      case "resolve.alias": {
        const item = input as FrameworkSlotInput<"resolve.alias">;
        assertTrimmedString(item.specifier, `${base.key}.specifier`);
        assertGeneratedModuleOrString(pluginId, item.id, item.replacement);
        return {
          ...base,
          slot: name,
          specifier: item.specifier,
          replacement: this.resolveModuleValue(
            item.replacement,
            {
              from: base.key,
              kind: "resolve-alias",
            },
            "file",
          ),
        };
      }
      case "resolve.external": {
        const item = input as FrameworkSlotInput<"resolve.external">;
        assertTrimmedString(item.specifier, `${base.key}.specifier`);
        if (item.source !== undefined) {
          assertTrimmedString(item.source, `${base.key}.source`);
        }
        return {
          ...base,
          slot: name,
          specifier: item.specifier,
          ...(item.source ? { source: item.source } : {}),
          runtime: validateEnum(
            item.runtime ?? "all",
            CONTRIBUTION_RUNTIMES,
            `${base.key}.runtime`,
          ),
        };
      }
    }
    throw new Error(
      `[evjs] Plugin "${pluginId}" requested unsupported slot "${String(name)}".`,
    );
  }

  private createSlotBase(
    pluginId: string,
    input: { id: string },
    namespace?: string,
  ): Pick<FrameworkSlotPlanItem, "key" | "id" | "pluginId"> {
    const id = validateContributionId(input.id, pluginId);
    return {
      key: this.reserveKey(pluginId, id, "slot contribution", namespace),
      id,
      pluginId,
    };
  }

  private createGeneratedModule(input: {
    pluginId: string;
    id: string;
    key: string;
    scope: GeneratedScope;
    source: GeneratedSource;
    extension: string;
  }): InternalGeneratedModule {
    const pluginSegment = input.pluginId;
    const idSlug = sanitizePortableArtifactPathSegment(input.id);
    const specifierPath = reserveUniquePortableArtifactPath(
      this.usedGeneratedModulePathKeys,
      (attempt) =>
        `${pluginSegment}/${collisionSafeArtifactStem(idSlug, input.key, attempt)}`,
      `Plugin "${input.pluginId}" generated module "${input.id}" artifact path`,
    );
    const file = `./${GENERATED_IR_DIR}/plugins/${specifierPath}${input.extension}`;
    const specifier = `evjs:generated/${specifierPath}`;
    return {
      key: input.key,
      id: input.id,
      pluginId: input.pluginId,
      scope: input.scope,
      source: input.source,
      extension: input.extension,
      file,
      absoluteFile: path.resolve(this.options.cwd, file),
      specifier,
    };
  }

  private reserveKey(
    pluginId: string,
    id: string,
    label: string,
    namespace?: string,
  ): string {
    const key = namespace
      ? `${pluginId}:@evjs/${namespace.length}:${namespace}:${id}`
      : `${pluginId}:${id}`;
    const existing = this.seenKeys.get(key);
    if (existing) {
      throw new Error(
        `[evjs] Duplicate contribution id "${id}" in plugin "${pluginId}". It was already used by ${existing}.`,
      );
    }
    this.seenKeys.set(key, label);
    return key;
  }

  private resolveModuleValue(
    value: GeneratedModuleRef | string,
    edge?: InternalImportEdgeInput,
    mode: "specifier" | "file" = "specifier",
  ): string {
    if (typeof value === "string") return value;
    const module = this.resolveGeneratedModule(value);
    const specifier = mode === "file" ? module.file : module.specifier;
    this.addImportEdge(module, edge ? { ...edge, specifier } : undefined);
    return specifier;
  }

  private importOf(
    ref: GeneratedModuleRef,
    edge?: InternalImportEdgeInput,
  ): string {
    const module = this.resolveGeneratedModule(ref);
    const specifier = edge?.specifier ?? module.specifier;
    this.addImportEdge(module, edge ? { ...edge, specifier } : undefined);
    return specifier;
  }

  private importSpecifierFromGeneratedFile(
    ref: GeneratedModuleRef,
    fromFile: string,
  ): string {
    return toGeneratedImportSpecifier(
      this.options.cwd,
      fromFile,
      this.resolveGeneratedModule(ref).file,
    );
  }

  private resolveGeneratedModule(
    ref: GeneratedModuleRef,
  ): InternalGeneratedModule {
    const module = this.refs.get(assertGeneratedModuleRef(ref).key);
    if (!module) {
      throw new Error(
        "[evjs] Generated module ref does not belong to this build.",
      );
    }
    return module;
  }

  private addImportEdge(
    module: InternalGeneratedModule,
    edge: InternalImportEdgeInput | undefined,
  ): void {
    if (!edge) return;
    const specifier = edge.specifier ?? module.specifier;
    const edgeKey = `${edge.from}\0${module.key}\0${edge.kind}\0${specifier}`;
    if (!this.seenImportEdges.has(edgeKey)) {
      this.seenImportEdges.add(edgeKey);
      this.importEdges.push({
        from: edge.from,
        to: module.key,
        kind: edge.kind,
        specifier,
      });
    }
  }
}

function isTargetedSlotPlanItem(
  slot: FrameworkSlotPlanItem,
): slot is TargetedSlotPlanItem {
  return (
    slot.slot === "client.entry" ||
    (slot.slot === "server.entry" && slot.mode !== "create") ||
    slot.slot === "application.wrapper" ||
    slot.slot === "page.wrapper" ||
    slot.slot === "html.tag"
  );
}

/** Render every generated leaf before publication mutates canonical `.ev`. */
function renderGeneratedIRImage(
  cwd: string,
  graph: CoreGraph,
  plan: BuildPlan,
  modules: InternalGeneratedModule[],
  generated: GeneratedFrameworkPlan,
  injectBundledCoreJs: boolean,
  includeFrameworkSnapshots: boolean,
): GeneratedIRImage {
  const rootDir = path.resolve(cwd, GENERATED_IR_DIR);
  const files = new Map<string, GeneratedIRImageFile>();
  const addFile = (absoluteFile: string, source: string): void => {
    const file = toGeneratedIRImagePath(rootDir, absoluteFile);
    if (file === GENERATED_IR_MANIFEST) {
      throw new Error(
        `[evjs] Generated IR leaf "${file}" conflicts with the reserved completion manifest.`,
      );
    }
    if (files.has(file)) {
      throw new Error(`[evjs] Generated IR leaf "${file}" was rendered twice.`);
    }
    files.set(file, Object.freeze({ file, source }));
  };

  addFile(path.join(rootDir, GENERATED_IR_TYPES), createGeneratedTypesSource());
  addFile(
    path.resolve(cwd, API_CLIENT_FILE),
    createApiClientSource(graph, plan),
  );
  if (needsServerFunctionTransport(plan)) {
    addFile(
      path.resolve(cwd, SERVER_FUNCTION_TRANSPORT_FILE),
      createServerFunctionTransportSource(plan),
    );
  }
  if (includeFrameworkSnapshots) {
    addFile(
      path.join(rootDir, "framework/core-graph.json"),
      stringifyGeneratedJson({ generatedBy: "evjs", graph }),
    );
    addFile(
      path.join(rootDir, "framework/build-plan.json"),
      stringifyGeneratedJson({ version: 1, generatedBy: "evjs", plan }),
    );
  }

  for (const module of modules) {
    if (module.resolvedSource === undefined) {
      throw new Error(
        `[evjs] Generated module "${module.key}" source was not resolved before rendering.`,
      );
    }
    addFile(
      module.absoluteFile,
      withGeneratedHeader(module.resolvedSource, module.extension, {
        fromFile: module.absoluteFile,
        rootDir,
      }),
    );
  }

  for (const entry of generated.entries) {
    const buildEntry = plan.entries.find((item) => item.name === entry.name);
    if (!buildEntry) {
      throw new Error(
        `[evjs] Generated entry "${entry.name}" has no matching BuildPlan entry.`,
      );
    }
    const absoluteFile = path.resolve(cwd, entry.file);
    addFile(
      absoluteFile,
      withGeneratedHeader(
        createEntrySource(cwd, buildEntry, entry, plan, injectBundledCoreJs),
        ".ts",
        { fromFile: absoluteFile, rootDir },
      ),
    );
  }

  return Object.freeze({
    files: Object.freeze(
      [...files.values()].sort((left, right) =>
        left.file.localeCompare(right.file),
      ),
    ),
    manifest: stringifyGeneratedJson(createManifestView(plan, graph)),
  });
}

function generatedScopeForEntry(entry: BuildEntry): GeneratedScope {
  if (entry.owner?.pageId) {
    return { kind: "page", pageId: entry.owner.pageId };
  }
  if (entry.environment === "server") {
    return { kind: "server" };
  }
  return { kind: "application" };
}

/**
 * Fold generated-module aliases and ordered resolve slots into the plan. Slot
 * order is precedence order, so a later contribution replaces an earlier value
 * for the same specifier.
 */
function applyResolveContributions(
  plan: BuildPlan,
  generated: GeneratedFrameworkPlan,
): void {
  const generatedFileBySpecifier = new Map(
    generated.modules.map((module) => [module.specifier, module.file]),
  );
  const alias: Record<string, string> = {
    ...(plan.resolve?.alias ?? {}),
    [API_CLIENT_MODULE]: API_CLIENT_FILE,
    ...Object.fromEntries(
      generated.modules.map((module) => [module.specifier, module.file]),
    ),
  };
  const external = { ...(plan.resolve?.external ?? {}) };

  for (const item of generated.slots) {
    if (item.slot === "resolve.alias") {
      alias[item.specifier] =
        generatedFileBySpecifier.get(item.replacement) ?? item.replacement;
    }
    if (item.slot === "resolve.external") {
      external[item.specifier] = {
        ...(item.source ? { source: item.source } : {}),
        runtime: item.runtime,
      };
    }
  }

  plan.resolve = {
    ...(Object.keys(alias).length > 0 ? { alias } : {}),
    ...(Object.keys(external).length > 0 ? { external } : {}),
  };
}

/**
 * A request-middleware slot is itself a server runtime capability. Ensure it
 * has the same single server-runtime entry used by discovered routes,
 * functions, and request-time renderers.
 */
function ensureServerEntryForMiddlewareContributions(
  plan: BuildPlan,
  generated: GeneratedFrameworkPlan,
): void {
  if (
    getSlotItemsFromGenerated(generated, "server.request.middleware").length ===
    0
  ) {
    return;
  }
  const serverEntries = plan.entries.filter(
    (entry) => entry.kind === "server-runtime",
  );
  if (serverEntries.length > 1) {
    throw new Error(
      `[evjs] Framework plan has multiple server-runtime entries: ${serverEntries
        .map((entry) => `"${entry.name}"`)
        .join(", ")}.`,
    );
  }
  const existing = serverEntries[0];
  if (existing) {
    if (existing.metadata?.type !== "server-app") {
      existing.metadata = {
        type: "server-app",
        routes: [],
      };
    }
    return;
  }

  plan.entries.push({
    name: "server",
    import: "./.ev/entries/server.ts",
    environment: "server",
    runtime: "node",
    kind: "server-runtime",
    metadata: {
      type: "server-app",
      routes: [],
    },
  });
  plan.server = {
    ...plan.server,
    entry: "./.ev/entries/server.ts",
  };
}

function assertUniqueBuildEntryNames(entries: BuildEntry[]): void {
  const names = new Set<string>();
  for (const entry of entries) {
    if (names.has(entry.name)) {
      throw new Error(
        `[evjs] Framework plan contains duplicate build entry name "${entry.name}" after applying plugin contributions.`,
      );
    }
    names.add(entry.name);
  }
}

/**
 * Select entries that need framework facades while retaining each original
 * import as the source behind its generated `.ev` entry.
 */
function createGeneratedEntryPlans(
  plan: BuildPlan,
  generated: GeneratedFrameworkPlan,
  injectBundledCoreJs: boolean,
): GeneratedEntryPlan[] {
  const used = new Set<string>();
  return plan.entries
    .filter((entry) =>
      shouldGenerateEntry(entry, plan, generated, injectBundledCoreJs),
    )
    .map((entry) => {
      const fileName = uniqueEntryFileName(entry.name, used);
      return {
        name: entry.name,
        file: `./${GENERATED_IR_DIR}/entries/${fileName}`,
        originalImport: entry.import,
        kind: entry.kind,
        environment: entry.environment,
      };
    });
}

function shouldGenerateEntry(
  entry: BuildEntry,
  plan: BuildPlan,
  generated: GeneratedFrameworkPlan,
  injectBundledCoreJs: boolean,
): boolean {
  if (entry.metadata) return true;
  if (
    entry.kind === "page-server" ||
    entry.kind === "rsc-page" ||
    entry.kind === "ppr-shell" ||
    entry.kind === "ppr-region"
  ) {
    return true;
  }
  if (entry.environment === "client") {
    return (
      injectBundledCoreJs ||
      needsServerFunctionTransport(plan) ||
      getMatchingClientEntrySlots(plan, entry).length > 0 ||
      getSlotItemsFromGenerated<ClientEntrySlotPlanItem>(
        generated,
        "client.entry",
      ).some((slot) => targetMatchesEntry(slot.target, entry))
    );
  }
  return false;
}

/**
 * Make generated facades the concrete compiler inputs and keep the server
 * runtime and renderer projections synchronized with those rewritten imports.
 */
function rewritePlanEntriesToGeneratedFiles(
  plan: BuildPlan,
  entries: GeneratedEntryPlan[],
): void {
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  plan.entries = plan.entries.map((entry) => {
    const generated = byName.get(entry.name);
    return generated ? { ...entry, import: generated.file } : entry;
  });

  const serverEntry = plan.entries.find(
    (entry) => entry.kind === "server-runtime",
  );
  plan.server = {
    ...plan.server,
    ...(serverEntry ? { entry: serverEntry.import } : {}),
    ...(plan.server.renderers
      ? {
          renderers: plan.server.renderers.map((renderer) => {
            const generated = byName.get(renderer.name);
            return generated
              ? { ...renderer, import: generated.file }
              : renderer;
          }),
        }
      : {}),
  };
}

function targetMatchesHtml(
  target: ContributionTarget | undefined,
  html: Pick<HtmlDocumentInfo, "applicationId" | "owner">,
): boolean {
  if (!target) return true;
  if (target.kind === "application") {
    return (
      target.applicationId === undefined ||
      target.applicationId === html.applicationId
    );
  }
  return html.owner.kind === "page" && target.pageId === html.owner.pageId;
}

function targetMatchesHtmlOwner(
  target: ContributionTarget,
  owner: { appId?: string; pageId?: string },
): boolean {
  if (target.kind === "application") {
    return Boolean(
      owner.appId &&
        (target.applicationId === undefined ||
          target.applicationId === owner.appId),
    );
  }
  return target.pageId === owner.pageId;
}

function uniqueEntryFileName(name: string, used: Set<string>): string {
  const base = sanitizePortableArtifactPathSegment(name);
  return reserveUniquePortableArtifactPath(
    used,
    (attempt) => `${collisionSafeArtifactStem(base, name, attempt)}.ts`,
    `Generated entry "${name}" artifact path`,
  );
}

function collisionSafeArtifactStem(
  base: string,
  identity: string,
  attempt: number,
): string {
  if (attempt === 0) return base;
  const suffix = shortHash(identity);
  return attempt === 1 ? `${base}-${suffix}` : `${base}-${suffix}-${attempt}`;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

function validateContributionId(id: string, pluginId: string): string {
  if (typeof id !== "string" || id.trim() === "") {
    throw new Error(
      `[evjs] Plugin "${pluginId}" contribution id must be a non-empty string.`,
    );
  }
  if (id !== id.trim()) {
    throw new Error(
      `[evjs] Plugin "${pluginId}" contribution id "${id}" must not contain leading or trailing whitespace.`,
    );
  }
  if (id.startsWith("@evjs/")) {
    throw new Error(
      `[evjs] Plugin "${pluginId}" contribution id "${id}" uses the reserved "@evjs/" prefix.`,
    );
  }
  return id;
}

function snapshotGeneratedScope(
  pluginId: string,
  id: string,
  scope: GeneratedScope,
): GeneratedScope {
  if (!scope || typeof scope !== "object") {
    throw new Error(
      `[evjs] Plugin "${pluginId}" generated module "${id}" must declare a valid scope.`,
    );
  }
  if (scope.kind === "application" || scope.kind === "server") {
    return Object.freeze({ kind: scope.kind });
  }
  if (
    scope.kind === "page" &&
    typeof scope.pageId === "string" &&
    scope.pageId.trim()
  ) {
    return Object.freeze({ kind: "page", pageId: scope.pageId });
  }
  throw new Error(
    `[evjs] Plugin "${pluginId}" generated module "${id}" has an invalid scope.`,
  );
}

function validateContributionTarget(
  target: ContributionTarget,
): ContributionTarget {
  if (target.kind === "application") {
    if (target.applicationId !== undefined) {
      assertTrimmedString(target.applicationId, "target.applicationId");
    }
    return target.applicationId === undefined
      ? { kind: "application" }
      : { ...target };
  }
  if (target.kind === "page") {
    assertTrimmedString(target.pageId, "target.pageId");
    return { ...target };
  }
  throw new Error('[evjs] target.kind must be "application" or "page".');
}

function validateApplicationContributionTarget(target: unknown): {
  kind: "application";
  applicationId?: string;
} {
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    throw new Error(
      "[evjs] application.wrapper target must be an Application target.",
    );
  }
  if (Reflect.get(target, "kind") !== "application") {
    throw new Error(
      '[evjs] application.wrapper target.kind must be "application".',
    );
  }
  return validateContributionTarget(target as ContributionTarget) as {
    kind: "application";
    applicationId?: string;
  };
}

function validateServerEntryTarget(target: unknown): {
  kind: "page";
  pageId: string;
} {
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    throw new Error("[evjs] server.entry target must be a Page target.");
  }
  if (Reflect.get(target, "kind") !== "page") {
    throw new Error('[evjs] server.entry target.kind must be "page".');
  }
  return validateContributionTarget(target as ContributionTarget) as {
    kind: "page";
    pageId: string;
  };
}

function assertGeneratedModuleOrString(
  pluginId: string,
  id: string,
  value: GeneratedModuleRef | string,
): void {
  if (typeof value === "string") {
    assertTrimmedString(value, `${pluginId}:${id}.module`);
    return;
  }
  assertGeneratedModuleRef(value);
}

function validateEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value === "string" && allowed.includes(value as T)) {
    return value as T;
  }
  throw new Error(
    `[evjs] ${label} must be one of: ${allowed.map((item) => `"${item}"`).join(", ")}.`,
  );
}

function validateRawString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`[evjs] ${label} must be a string.`);
  }
  return value;
}

function validateHtmlAttrs(
  value: unknown,
  label: string,
): Record<string, string | boolean> {
  assertRecord(value, label);
  const attrs: Record<string, string | boolean> = {};
  for (const [name, attrValue] of Object.entries(value)) {
    assertTrimmedString(name, `${label} attribute name`);
    if (typeof attrValue !== "string" && typeof attrValue !== "boolean") {
      throw new Error(
        `[evjs] ${label}.${name} must be a string or boolean value.`,
      );
    }
    attrs[name] = attrValue;
  }
  return attrs;
}

function assertRecord(value: unknown, label: string): asserts value is object {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`[evjs] ${label} must be an object.`);
  }
}

function assertTrimmedString(value: unknown, label: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`[evjs] ${label} must be a non-empty string.`);
  }
  if (value !== value.trim()) {
    throw new Error(
      `[evjs] ${label} must not contain leading or trailing whitespace.`,
    );
  }
}

function assertGeneratedModuleRef(
  ref: GeneratedModuleRef,
): InternalGeneratedModuleRef {
  if (
    ref &&
    typeof ref === "object" &&
    (ref as unknown as InternalGeneratedModuleRef).__evGeneratedModuleRef ===
      generatedModuleRefSymbol
  ) {
    return ref as unknown as InternalGeneratedModuleRef;
  }
  throw new Error(
    "[evjs] Expected a GeneratedModuleRef returned by emit.module() or emit.data().",
  );
}

function toGeneratedModulePlan(
  module: InternalGeneratedModule,
): GeneratedModulePlan {
  if (module.resolvedSource === undefined) {
    throw new Error(
      `[evjs] Generated module "${module.key}" source must be resolved before creating the generated plan.`,
    );
  }
  return {
    key: module.key,
    id: module.id,
    pluginId: module.pluginId,
    scope: module.scope,
    file: module.file,
    specifier: module.specifier,
    extension: module.extension,
    sourceHash: hashText(module.resolvedSource),
  };
}

function hashStableValue(value: unknown): string {
  return hashText(JSON.stringify(sortStableValue(value)));
}

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sortStableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortStableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => {
        if (left < right) return -1;
        if (left > right) return 1;
        return 0;
      })
      .map(([key, nested]) => [key, sortStableValue(nested)]),
  );
}

function createGeneratedFrameworkFiles(
  plan: BuildPlan,
  includeFrameworkSnapshots: boolean,
): GeneratedFrameworkPlan["frameworkFiles"] {
  return [
    { id: "api-client", file: API_CLIENT_FILE },
    ...(needsServerFunctionTransport(plan)
      ? [
          {
            id: "server-function-transport" as const,
            file: SERVER_FUNCTION_TRANSPORT_FILE,
          },
        ]
      : []),
    ...(includeFrameworkSnapshots
      ? [
          {
            id: "core-graph" as const,
            file: `./${GENERATED_IR_DIR}/framework/core-graph.json`,
          },
          {
            id: "build-plan" as const,
            file: `./${GENERATED_IR_DIR}/framework/build-plan.json`,
          },
        ]
      : []),
  ];
}
