import type { BuildEntry, BuildPlan, CoreGraph } from "@evjs/shared/manifest";
import type {
  FrameworkApplicationEntryView,
  FrameworkApplicationView,
  FrameworkEntryOwner,
  FrameworkEntryView,
  FrameworkRouteView,
  FrameworkView,
} from "../../../plugin/index.js";

/**
 * Create the cloned, deeply frozen graph/plan projection exposed to plugins.
 * Callers can inspect semantic ownership and materialized entries but cannot
 * mutate framework IR.
 */
export function createFrameworkView(
  graph: CoreGraph,
  plan: BuildPlan,
): FrameworkView {
  const entries = plan.entries.map(createFrameworkEntryView);
  return deepFreeze({
    applications: createFrameworkApplicationViews(graph),
    pages: Object.values(graph.pages).map(createFrameworkPageView),
    routes: createFrameworkRouteViews(graph),
    documents: Object.values(graph.documents).map(cloneJson),
    serverRoutes: graph.serverRoutes.map(cloneJson),
    serverFunctions: graph.serverFunctions.map(cloneJson),
    entries,
    getEntry(name) {
      return entries.find((entry) => entry.name === name);
    },
    getApplicationEntry(applicationId) {
      const candidates = entries.filter(isFrameworkApplicationEntryView);
      if (applicationId) {
        return candidates.find(
          (entry) => entry.owner?.applicationId === applicationId,
        );
      }
      return candidates.length === 1 ? candidates[0] : undefined;
    },
  });
}

export function findFrameworkEntry(
  plan: BuildPlan,
  view: FrameworkEntryView,
  pluginId: string,
  id: string,
): BuildEntry {
  const entry = plan.entries.find((item) => item.name === view.name);
  if (entry) return entry;
  throw new Error(
    `[evjs] Plugin "${pluginId}" entry facade "${id}" references unknown framework entry "${view.name}".`,
  );
}

export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  return value;
}

function createFrameworkRouteViews(graph: CoreGraph): FrameworkView["routes"] {
  return graph.routes.map(
    (route): FrameworkRouteView => ({
      id: route.id,
      applicationId: route.applicationId,
      ...(route.parentId !== undefined ? { parentId: route.parentId } : {}),
      pattern: cloneJson(route.pattern),
      target: cloneJson(route.target),
      facets: cloneJson(route.facets),
      provenance: cloneJson(route.provenance),
    }),
  );
}

function createFrameworkApplicationViews(
  graph: CoreGraph,
): FrameworkApplicationView[] {
  return Object.values(graph.applications).map(createCoreApplicationView);
}

function createCoreApplicationView(
  application: CoreGraph["applications"][string],
): FrameworkApplicationView {
  return {
    id: application.id,
    root: application.root,
    routingMode: application.routingMode,
    ...(application.layout ? { layout: application.layout } : {}),
    pageIds: [...application.pageIds],
    routeIds: [...application.routeIds],
    documentIds: [...application.documentIds],
    plugins: cloneJson(application.plugins),
    provenance: cloneJson(application.provenance),
  };
}

function createFrameworkPageView(
  page: CoreGraph["pages"][string],
): FrameworkView["pages"][number] {
  return {
    id: page.id,
    applicationId: page.applicationId,
    source: {
      module: page.source.module,
      scope: cloneJson(page.source.scope),
      provider: page.source.provider,
      ...(page.source.config ? { config: page.source.config } : {}),
    },
    plugins: createFrameworkPagePluginSettingsView(page.plugins),
    render: page.render,
    ...(page.componentModel ? { componentModel: page.componentModel } : {}),
    ...(page.hydrate ? { hydrate: page.hydrate } : {}),
    ...(page.prerender ? { prerender: cloneJson(page.prerender) } : {}),
    ...(page.ppr ? { ppr: cloneJson(page.ppr) } : {}),
    ...(page.metadata ? { metadata: cloneJson(page.metadata) } : {}),
    provenance: cloneJson(page.provenance),
  };
}

function createFrameworkPagePluginSettingsView(
  settings: CoreGraph["pages"][string]["plugins"],
): FrameworkView["pages"][number]["plugins"] {
  return Object.fromEntries(
    Object.entries(settings).map(([id, setting]) =>
      setting.enabled
        ? [id, { enabled: true, options: cloneJson(setting.options) }]
        : [id, { enabled: false }],
    ),
  );
}

function createFrameworkEntryView(entry: BuildEntry): FrameworkEntryView {
  const { owner: buildOwner, ...view } = cloneJson(entry);
  const owner = createFrameworkEntryOwner(buildOwner);
  if (view.kind === "app-client") {
    if (view.metadata?.type !== "pages-app") {
      throw new Error(
        `[evjs] Application client entry "${view.name}" is missing normalized Application metadata.`,
      );
    }
    return {
      ...view,
      kind: "application-client",
      ...(owner ? { owner } : {}),
      metadata: {
        ...view.metadata,
        type: "application",
      },
    };
  }
  return {
    ...view,
    ...(owner ? { owner } : {}),
  } as FrameworkEntryView;
}

function createFrameworkEntryOwner(
  owner: BuildEntry["owner"],
): FrameworkEntryOwner | undefined {
  if (!owner) return undefined;
  return {
    ...(owner.appId ? { applicationId: owner.appId } : {}),
    ...(owner.pageId ? { pageId: owner.pageId } : {}),
    ...(owner.routeId ? { routeId: owner.routeId } : {}),
    ...(owner.regionId ? { regionId: owner.regionId } : {}),
  };
}

function isFrameworkApplicationEntryView(
  entry: FrameworkEntryView,
): entry is FrameworkApplicationEntryView {
  return (
    entry.kind === "application-client" &&
    entry.metadata?.type === "application"
  );
}
