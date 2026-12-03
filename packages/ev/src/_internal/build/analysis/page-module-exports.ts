import type { Expression, ModuleItem } from "@swc/types";
import { collectModuleExportNames } from "./module-exports.js";
import { parseRouteModuleWithError } from "./route-module.js";
import { collectStaticRuntimeImports } from "./static-imports.js";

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
  hasUnresolvedExports?: true;
  staticImports?: string[];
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
  if (analysis.hasUnresolvedExports) {
    return true;
  }
  return analysis.routeLifecycle.some((name) =>
    PAGE_EAGER_ROUTE_LIFECYCLE_EXPORTS.has(name),
  );
}

/** Collect Page exports whose runtime meaning depends on the render contract. */
export function analyzePageModuleExports(
  source: string,
  includeImports = false,
): PageModuleExportAnalysis {
  const { ast } = parseRouteModuleWithError(source);
  if (!ast) {
    return {
      renderingConfig: [],
      routeLifecycle: [],
      hasUnresolvedExports: true,
    };
  }

  const exportedNames = new Set(collectModuleExportNames(ast.body));
  // The name collector handles explicit bindings. A wildcard or a destructured
  // declaration can expose a synchronous route option without naming it here.
  const hasUnresolvedExports = ast.body.some(
    (item) =>
      (item.type === "ExportAllDeclaration" &&
        (item as { typeOnly?: boolean }).typeOnly !== true) ||
      (item.type === "ExportDeclaration" &&
        item.declaration.type === "VariableDeclaration" &&
        item.declaration.declarations.some(
          ({ id }) => id.type !== "Identifier",
        )),
  );
  return {
    renderingConfig: PAGE_RENDERING_CONFIG_EXPORTS.filter((name) =>
      exportedNames.has(name),
    ),
    routeLifecycle: PAGE_ROUTE_LIFECYCLE_EXPORTS.filter((name) =>
      exportedNames.has(name),
    ),
    ...(hasUnresolvedExports ? { hasUnresolvedExports: true as const } : {}),
    ...(includeImports && ast.body.every(isDeferredDeclaration)
      ? { staticImports: collectStaticRuntimeImports(ast.body) }
      : {}),
  };
}
// Automatic chunking may change when a module is evaluated. Admit only
// declarations whose initializers do no work at module evaluation time.
function isDeferredDeclaration(item: ModuleItem): boolean {
  switch (item.type) {
    case "ImportDeclaration":
      return item.typeOnly || item.specifiers.length > 0;
    case "ExportDeclaration":
      return isDeferredDeclaration(item.declaration);
    case "ExportDefaultDeclaration":
      return (
        item.decl.type === "FunctionExpression" ||
        item.decl.type === "TsInterfaceDeclaration"
      );
    case "ExportDefaultExpression":
      return isDeferredValue(item.expression);
    case "ExpressionStatement":
      return item.expression.type === "StringLiteral";
    case "VariableDeclaration":
      return item.declarations.every(
        ({ id, init }) =>
          id.type === "Identifier" && (!init || isDeferredValue(init)),
      );
    case "TsTypeAliasDeclaration":
    case "TsInterfaceDeclaration":
    case "ExportNamedDeclaration":
    case "FunctionDeclaration":
    case "EmptyStatement":
      return true;
    default:
      return false;
  }
}

function isDeferredValue(value: Expression): boolean {
  switch (value.type) {
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
    case "BigIntLiteral":
      return true;
    case "TsAsExpression":
    case "TsSatisfiesExpression":
    case "ParenthesisExpression":
      return isDeferredValue(value.expression);
    default:
      return false;
  }
}
