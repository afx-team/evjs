import { collectModuleExportNames } from "./module-exports.js";
import { parseRouteModuleWithError } from "./route-module.js";

const PAGE_RENDERING_CONFIG_EXPORTS = [
  "render",
  "hydrate",
  "prerender",
  "rsc",
] as const;

const PAGE_ROUTE_LIFECYCLE_EXPORTS = [
  "beforeLoad",
  "loader",
  "validateSearch",
  "pendingComponent",
  "errorComponent",
  "notFoundComponent",
] as const;

const PAGE_EAGER_ROUTE_LIFECYCLE_EXPORTS = new Set<PageRouteLifecycleExport>([
  "validateSearch",
  "pendingComponent",
]);

export type PageRenderingConfigExport =
  (typeof PAGE_RENDERING_CONFIG_EXPORTS)[number];

export type PageRouteLifecycleExport =
  (typeof PAGE_ROUTE_LIFECYCLE_EXPORTS)[number];

export interface PageModuleExportAnalysis {
  renderingConfig: PageRenderingConfigExport[];
  routeLifecycle: PageRouteLifecycleExport[];
  hasExportAll?: true;
}

/**
 * Determine whether a SPA Page module must stay eagerly imported even when
 * `routing.lazyRoutes` is enabled.
 *
 * TanStack Router invokes `validateSearch` synchronously during route matching
 * and inspects `pendingComponent` before `beforeLoad` begins, so pages
 * exporting either option (or using runtime `export *` re-exports whose named
 * exports are not statically visible here) cannot be deferred behind a lazy
 * `beforeLoad` chunk without changing first-visit behavior.
 */
export function requiresEagerPageRouteModule(
  analysis: PageModuleExportAnalysis,
): boolean {
  if (analysis.hasExportAll) {
    return true;
  }
  return analysis.routeLifecycle.some((name) =>
    PAGE_EAGER_ROUTE_LIFECYCLE_EXPORTS.has(name),
  );
}

/** Collect Page exports whose runtime meaning depends on the render contract. */
export function analyzePageModuleExports(
  source: string,
): PageModuleExportAnalysis {
  const { ast } = parseRouteModuleWithError(source);
  if (!ast) {
    return { renderingConfig: [], routeLifecycle: [] };
  }

  const exportedNames = new Set(collectModuleExportNames(ast.body));
  const hasExportAll = ast.body.some(
    (item) =>
      item.type === "ExportAllDeclaration" &&
      (item as { typeOnly?: boolean }).typeOnly !== true,
  );
  return {
    renderingConfig: PAGE_RENDERING_CONFIG_EXPORTS.filter((name) =>
      exportedNames.has(name),
    ),
    routeLifecycle: PAGE_ROUTE_LIFECYCLE_EXPORTS.filter((name) =>
      exportedNames.has(name),
    ),
    ...(hasExportAll ? { hasExportAll: true as const } : {}),
  };
}
