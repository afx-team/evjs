import { CANONICAL_PAGE_ROUTE_ROOT } from "../_internal/build/conventions/page-route-conventions.js";
import {
  assertConfigArray,
  assertNonEmptyString,
  assertPlainConfigRecord,
  assertSchemaConfigKeys,
  assertTrimmedNonEmptyString,
} from "./guards.js";
import type {
  Config,
  ResolvedConfigRoute,
  ResolvedConfigRouteApplication,
  ResolvedConfigRouteApplicationDocument,
} from "./types.js";

const DEFAULT_MOUNT = "#app";

export function resolveConfigRouteProfile<TBundlerCfg>(
  config: Config<TBundlerCfg>,
  defaultHtml: string,
  defaultMount: string = DEFAULT_MOUNT,
  defaultPageRoot: string = CANONICAL_PAGE_ROUTE_ROOT,
): ResolvedConfigRouteApplication | undefined {
  if (config.application === undefined) {
    return undefined;
  }
  if (config.routing !== undefined) {
    throw new Error(
      "[evjs] application.routes cannot be combined with routing. Choose either the explicit SPA route tree or canonical page.* discovery.",
    );
  }

  const rawApplication = assertPlainConfigRecord(
    config.application,
    "application",
    "an application object",
  );
  assertSchemaConfigKeys("configRouteApplication", rawApplication);
  const rawRoutes = rawApplication.routes;
  const routesPath = "application.routes";
  if (rawRoutes === undefined) {
    throw new Error(
      "[evjs] application requires a non-empty application.routes array.",
    );
  }
  if (!Array.isArray(rawRoutes) || rawRoutes.length === 0) {
    throw new Error(
      `[evjs] ${routesPath} must be a non-empty array of route objects.`,
    );
  }
  assertConfigArray(rawRoutes, routesPath);

  const pageRoot = resolveConfigRoutePageRoot(
    rawApplication.pageRoot,
    defaultPageRoot,
  );
  const document = resolveConfigRouteApplicationDocument(
    rawApplication.document,
    defaultHtml,
    defaultMount,
  );
  const routes = rawRoutes.map((route, index) =>
    resolveConfigRoute(route, `${routesPath}[${index}]`, pageRoot),
  );
  return {
    pageRoot,
    document,
    ...(rawApplication.layout === undefined
      ? {}
      : {
          layout: normalizeConfigRouteModuleReference(
            rawApplication.layout,
            "application.layout",
            "wrapper",
            defaultPageRoot,
          ),
        }),
    routes,
  };
}

function resolveConfigRoutePageRoot(
  value: unknown,
  defaultPageRoot: string,
): string {
  const reference =
    value === undefined
      ? defaultPageRoot
      : assertTrimmedNonEmptyString(value, "application.pageRoot");
  const normalized = reference.startsWith("./")
    ? reference.slice(2)
    : reference;
  const segments = normalized.split("/");
  if (
    reference.includes("\\") ||
    reference.includes("?") ||
    reference.includes("#") ||
    hasConfigPathControlCharacter(reference) ||
    reference.startsWith("/") ||
    /^[A-Za-z]:/.test(reference) ||
    normalized.length === 0 ||
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    )
  ) {
    throw new Error(
      '[evjs] application.pageRoot must be a safe project-relative directory such as "./src/pages" and must not escape the project.',
    );
  }
  return `./${normalized}`;
}

function resolveConfigRouteApplicationDocument(
  value: unknown,
  defaultHtml: string,
  defaultMount: string,
): ResolvedConfigRouteApplicationDocument {
  const document =
    value === undefined
      ? {}
      : assertPlainConfigRecord(
          value,
          "application.document",
          "a document object",
        );
  assertSchemaConfigKeys("configRouteDocument", document);
  return {
    template:
      document.template === undefined
        ? defaultHtml
        : assertNonEmptyString(
            document.template,
            "application.document.template",
          ),
    mount:
      document.mount === undefined
        ? defaultMount
        : assertNonEmptyString(document.mount, "application.document.mount"),
  };
}

function resolveConfigRoutePageId(
  value: unknown,
  path: string,
  pageRoot: string,
): string {
  const pageId = assertTrimmedNonEmptyString(value, path);
  if (pageId === ".") return pageId;
  const segments = pageId.split("/");
  if (
    pageId.includes("\\") ||
    pageId.includes("?") ||
    pageId.includes("#") ||
    hasConfigPathControlCharacter(pageId) ||
    pageId.startsWith("/") ||
    pageId.endsWith("/") ||
    /^[A-Za-z]:/.test(pageId) ||
    segments.some(
      (segment) =>
        segment === "" ||
        segment === "." ||
        segment === ".." ||
        segment === "__proto__" ||
        segment === "constructor" ||
        segment === "prototype",
    )
  ) {
    throw new Error(
      `[evjs] ${path} must be a safe Page id relative to application.pageRoot "${pageRoot}" and must not escape that directory.`,
    );
  }
  return pageId;
}

function deriveConfigRoutePageIdFromComponent(
  component: string,
  pageRoot: string,
  path: string,
): string {
  if (component === pageRoot) return ".";
  const prefix = `${pageRoot}/`;
  if (!component.startsWith(prefix)) {
    throw new Error(
      `[evjs] ${path} resolves to "${component}", outside application.pageRoot "${pageRoot}". Page components must resolve inside the configured Page source root.`,
    );
  }
  const relative = component
    .slice(prefix.length)
    .replace(/\.(?:tsx?|jsx?)$/, "");
  let pageId = relative;
  if (relative === "index" || relative === "page") {
    pageId = ".";
  } else if (relative.endsWith("/index")) {
    pageId = relative.slice(0, -"/index".length);
  } else if (relative.endsWith("/page")) {
    pageId = relative.slice(0, -"/page".length);
  }
  return resolveConfigRoutePageId(pageId, `${path} Page id`, pageRoot);
}

function hasConfigPathControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function resolveConfigRoute(
  value: unknown,
  routePath: string,
  pageRoot: string,
): ResolvedConfigRoute {
  const route = assertPlainConfigRecord(value, routePath, "a route object");
  assertSchemaConfigKeys("configRoute", route, routePath);

  const pathValue = resolveOptionalConfigRoutePath(
    route.path,
    `${routePath}.path`,
  );
  if (route.page !== undefined && route.component !== undefined) {
    throw new Error(
      `[evjs] ${routePath} must declare only one of page or component.`,
    );
  }
  const component =
    route.component === undefined
      ? undefined
      : normalizeConfigRouteModuleReference(
          route.component,
          `${routePath}.component`,
          "component",
          pageRoot,
        );
  let page: string | undefined;
  if (route.page !== undefined) {
    page = resolveConfigRoutePageId(route.page, `${routePath}.page`, pageRoot);
  } else if (component !== undefined) {
    page = deriveConfigRoutePageIdFromComponent(
      component,
      pageRoot,
      `${routePath}.component`,
    );
  }
  const redirect =
    route.redirect === undefined
      ? undefined
      : assertTrimmedNonEmptyString(route.redirect, `${routePath}.redirect`);
  if (page && redirect) {
    throw new Error(
      `[evjs] ${routePath} must not declare both page and redirect.`,
    );
  }

  const childValue = route.routes;
  let routes: ResolvedConfigRoute[] | undefined;
  if (childValue !== undefined) {
    if (!Array.isArray(childValue)) {
      throw new Error(
        `[evjs] ${routePath}.routes must be a non-empty array of route objects.`,
      );
    }
    const childPath = `${routePath}.routes`;
    assertConfigArray(childValue, childPath);
    if (childValue.length === 0) {
      if (!page) {
        throw new Error(
          `[evjs] ${childPath} must be a non-empty array of route objects.`,
        );
      }
    } else {
      routes = childValue.map((child, index) =>
        resolveConfigRoute(child, `${childPath}[${index}]`, pageRoot),
      );
    }
  }
  if (redirect && routes) {
    throw new Error(
      `[evjs] ${routePath} redirect routes cannot declare nested routes.`,
    );
  }
  if (!page && !redirect && !routes) {
    throw new Error(
      `[evjs] ${routePath} must declare page, redirect, or nested routes.`,
    );
  }

  let wrappers: string[] | undefined;
  if (route.wrappers !== undefined) {
    if (!Array.isArray(route.wrappers)) {
      throw new Error(`[evjs] ${routePath}.wrappers must be an array.`);
    }
    assertConfigArray(route.wrappers, `${routePath}.wrappers`);
    wrappers = route.wrappers.map((wrapper, index) =>
      normalizeConfigRouteModuleReference(
        wrapper,
        `${routePath}.wrappers[${index}]`,
        "wrapper",
        pageRoot,
      ),
    );
  }
  if (redirect && wrappers && wrappers.length > 0) {
    throw new Error(
      `[evjs] ${routePath} redirect routes cannot declare wrappers.`,
    );
  }
  const layout =
    route.layout === undefined || route.layout === false
      ? route.layout
      : normalizeConfigRouteModuleReference(
          route.layout,
          `${routePath}.layout`,
          "wrapper",
          pageRoot,
        );
  if (redirect && layout === false) {
    throw new Error(
      `[evjs] ${routePath} redirect routes cannot declare layout: false because redirects do not render a Page.`,
    );
  }
  if (redirect && typeof layout === "string") {
    throw new Error(
      `[evjs] ${routePath} redirect routes cannot declare layout because redirects do not render a Page.`,
    );
  }
  if (route.exact !== undefined && route.exact !== true) {
    throw new Error(
      `[evjs] ${routePath}.exact only accepts true because Core Routes already use exact terminal-match semantics; exact: false cannot be represented by the normalized route tree.`,
    );
  }
  if (route.exact === true && routes) {
    throw new Error(
      `[evjs] ${routePath}.exact: true is valid only on a terminal Route without nested routes.`,
    );
  }
  return {
    ...(pathValue !== undefined ? { path: pathValue } : {}),
    ...(page
      ? {
          page,
          ...(component ? { component } : {}),
        }
      : {}),
    ...(redirect ? { redirect } : {}),
    ...(wrappers ? { wrappers } : {}),
    ...(layout !== undefined ? { layout } : {}),
    ...(routes ? { routes } : {}),
  };
}

function resolveOptionalConfigRoutePath(
  value: unknown,
  path: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new Error(`[evjs] ${path} must be a string.`);
  }
  if (value.trim() !== value) {
    throw new Error(
      `[evjs] ${path} must not contain leading or trailing whitespace.`,
    );
  }
  return value;
}

function normalizeConfigRouteModuleReference(
  value: unknown,
  path: string,
  kind: "component" | "wrapper",
  pageRoot: string = CANONICAL_PAGE_ROUTE_ROOT,
): string {
  const reference = assertTrimmedNonEmptyString(value, path);
  if (
    reference.includes("\\") ||
    reference.includes("?") ||
    reference.includes("#") ||
    reference.startsWith("/") ||
    reference.startsWith("../") ||
    reference.includes("/../") ||
    reference.includes("/./") ||
    reference.endsWith("/..") ||
    reference.endsWith("/.") ||
    reference.includes("//")
  ) {
    throw createConfigRouteModuleReferenceError(path, kind, pageRoot);
  }

  let projectPath: string;
  if (kind === "component") {
    if (reference.startsWith("@/pages/")) {
      projectPath = `${pageRoot}/${reference.slice("@/pages/".length)}`;
    } else if (reference.startsWith("./src/")) {
      projectPath = reference;
    } else if (reference.startsWith("src/")) {
      projectPath = `./${reference}`;
    } else if (reference.startsWith("./")) {
      projectPath = `${pageRoot}/${reference.slice(2)}`;
    } else if (!reference.startsWith(".") && !reference.startsWith("@")) {
      projectPath = `${pageRoot}/${reference}`;
    } else {
      throw createConfigRouteModuleReferenceError(path, kind, pageRoot);
    }
  } else if (reference.startsWith("@/")) {
    projectPath = `./src/${reference.slice(2)}`;
  } else if (reference.startsWith("./src/")) {
    projectPath = reference;
  } else if (reference.startsWith("src/")) {
    projectPath = `./${reference}`;
  } else if (reference.startsWith("./")) {
    projectPath = `./src/${reference.slice(2)}`;
  } else if (!reference.startsWith(".") && !reference.startsWith("@")) {
    projectPath = `./src/${reference}`;
  } else {
    throw createConfigRouteModuleReferenceError(path, kind, pageRoot);
  }

  if (projectPath.endsWith("/")) {
    throw createConfigRouteModuleReferenceError(path, kind, pageRoot);
  }
  return projectPath;
}

function createConfigRouteModuleReferenceError(
  path: string,
  kind: "component" | "wrapper",
  pageRoot: string = CANONICAL_PAGE_ROUTE_ROOT,
): Error {
  return kind === "component"
    ? new Error(
        `[evjs] ${path} must reference a Page component inside application.pageRoot "${pageRoot}". Use "@/pages/..." as an alias for that root, a bare/"./" path relative to it, or a project source path that stays inside it.`,
      )
    : new Error(
        `[evjs] ${path} must be a project source reference using "@/...", "./src/...", or a bare/"./" path relative to src. Package, absolute, and parent-directory references are not supported by application.routes.`,
      );
}
