import {
  BUILD_IDENTIFIER_DESCRIPTION,
  formatConcreteRuntimePathSegmentValidationError,
  getConcreteRuntimePathSegmentValidationError,
  getPageRouteParamSegmentValidationError,
  getPathPatternValidationError,
  getUrlStringValidationError,
  isBuildIdentifier,
  normalizeRoutePathname,
  type PageRouteParamSegmentValidationError,
  type PathPatternValidationError,
  pageRoutePathShapeFromPath,
  type UrlStringValidationError,
} from "@evjs/shared";
import { assertPageMetadata } from "@evjs/shared/manifest";
import { isRecord } from "../shared/validation.js";
import type {
  FrameworkPageRuntime,
  FrameworkRouteRuntime,
  FrameworkRuntime,
} from "./runtime-contracts.js";

export function assertRendererRegistry(value: unknown, source: string): void {
  assertObject(value, source);

  for (const [name, entry] of Object.entries(value)) {
    if (!isRecord(entry)) {
      throw new Error(`[evjs] ${source}.${name} must be a renderer entry.`);
    }
    assertFunction(entry.load, `${source}.${name}.load`);
  }
}

export function assertOptionalRenderCoordinator(
  value: unknown,
  source: string,
): void {
  if (value === undefined || typeof value === "function") return;
  if (isRecord(value) && typeof value.render === "function") return;
  throw new Error(
    `[evjs] ${source} must be a render function or coordinator object.`,
  );
}

export function assertOptionalFunction(value: unknown, source: string): void {
  if (value !== undefined) {
    assertFunction(value, source);
  }
}

export function assertFunction(
  value: unknown,
  source: string,
): asserts value is (...args: never[]) => unknown {
  if (typeof value !== "function") {
    throw new Error(`[evjs] ${source} must be a function.`);
  }
}

export function assertObject(
  value: unknown,
  source: string,
): asserts value is Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`[evjs] ${source} must be an object.`);
  }
}

export function assertFrameworkRuntime(
  value: unknown,
  source: string,
): asserts value is FrameworkRuntime {
  assertObject(value, source);
  if (value.version !== 1) {
    throw new Error(`[evjs] ${source}.version must be 1.`);
  }
  assertBuildIdentifier(value.buildId, `${source}.buildId`);
  assertRuntimeString(value.publicPath, `${source}.publicPath`);
  assertObject(value.runtime, `${source}.runtime`);
  assertObject(value.runtime.server, `${source}.runtime.server`);
  assertRuntimePathname(
    value.runtime.server.basepath,
    `${source}.runtime.server.basepath`,
    true,
  );
  assertConcreteRuntimePathSegments(
    value.runtime.server.basepath,
    `${source}.runtime.server.basepath`,
  );
  assertRuntimeEndpoint(
    value.runtime.server.fn,
    `${source}.runtime.server.fn`,
    true,
  );
  assertRuntimeEndpoint(
    value.runtime.server.ppr,
    `${source}.runtime.server.ppr`,
  );
  assertRuntimeEndpoint(
    value.runtime.server.rsc,
    `${source}.runtime.server.rsc`,
  );
  if (value.runtime.transport !== undefined) {
    assertObject(value.runtime.transport, `${source}.runtime.transport`);
    assertRuntimeTransportBaseUrl(
      value.runtime.transport.baseUrl,
      `${source}.runtime.transport.baseUrl`,
    );
  }
  const { pages, routes } = assertFrameworkRuntimeRouting(value, source);
  assertObject(value.server, `${source}.server`);
  if (
    value.server.renderers !== undefined &&
    !isRecord(value.server.renderers)
  ) {
    throw new Error(`[evjs] ${source}.server.renderers must be an object.`);
  }
  if (isRecord(value.server.renderers)) {
    assertFrameworkRuntimeRenderers(
      value.server.renderers,
      `${source}.server.renderers`,
      pages,
      routes,
    );
  }
  if (value.rsc !== undefined) {
    assertFrameworkRuntimeRsc(value.rsc, `${source}.rsc`, pages);
  }
}

export function getFrameworkRuntimePages(
  runtime: FrameworkRuntime,
): Record<string, FrameworkPageRuntime> {
  return runtime.routing.pages;
}

export function getFrameworkRuntimeRoutes(
  runtime: FrameworkRuntime,
): FrameworkRouteRuntime[] {
  if (runtime.routing.kind === "spa") return runtime.routing.routes;
  if (runtime.routing.kind === "mpa") {
    return createRoutesFromFrameworkPages(runtime.routing.pages);
  }
  return [];
}

function assertFrameworkRuntimeRouting(
  value: Record<string, unknown>,
  source: string,
): {
  pages: Record<string, unknown>;
  routes: FrameworkRouteRuntime[];
} {
  if (value.pages !== undefined || value.routes !== undefined) {
    throw new Error(
      `[evjs] ${source}.pages and ${source}.routes are not supported. Use ${source}.routing.`,
    );
  }

  assertObject(value.routing, `${source}.routing`);
  assertObject(value.routing.pages, `${source}.routing.pages`);
  assertFrameworkRuntimePages(value.routing.pages, `${source}.routing.pages`);
  if (value.routing.kind === "spa") {
    if (!Array.isArray(value.routing.routes)) {
      throw new Error(`[evjs] ${source}.routing.routes must be an array.`);
    }
    assertFrameworkRuntimeRoutes(
      value.routing.routes,
      `${source}.routing.routes`,
      value.routing.pages,
    );
    return {
      pages: value.routing.pages,
      routes: value.routing.routes as FrameworkRouteRuntime[],
    };
  }
  if (value.routing.kind === "mpa") {
    const routes = createRoutesFromFrameworkPages(value.routing.pages);
    assertFrameworkRuntimeRoutes(
      routes,
      `${source}.routing.pages`,
      value.routing.pages,
    );
    return { pages: value.routing.pages, routes };
  }
  throw new Error(`[evjs] ${source}.routing.kind must be "spa" or "mpa".`);
}

function assertBuildIdentifier(value: unknown, source: string): void {
  assertString(value, source);
  if (!isBuildIdentifier(value)) {
    throw new Error(
      `[evjs] ${source} must contain only ${BUILD_IDENTIFIER_DESCRIPTION}.`,
    );
  }
}

function assertString(value: unknown, source: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`[evjs] ${source} must be a non-empty string.`);
  }
}

function assertRuntimeString(
  value: unknown,
  source: string,
): asserts value is string {
  assertString(value, source);
  if (value.trim() !== value) {
    throw new Error(
      `[evjs] ${source} must not contain leading or trailing whitespace.`,
    );
  }
}

function assertFrameworkRuntimePages(
  value: Record<string, unknown>,
  source: string,
): void {
  for (const [name, page] of Object.entries(value)) {
    assertRuntimeBuildIdentifierKey(name, source);
    const pageSource = `${source}.${name}`;
    assertObject(page, pageSource);
    assertAssetGroup(page.assets, `${pageSource}.assets`);
    if (page.metadata !== undefined) {
      assertPageMetadata(page.metadata, `${pageSource}.metadata`);
    }
    if (page.document !== undefined) {
      assertFrameworkDocumentShell(page.document, `${pageSource}.document`);
    }
    assertRenderMode(page.render, `${pageSource}.render`);
    assertPageRendering(page.rendering, `${pageSource}.rendering`);
    if (page.path !== undefined) {
      assertRuntimePathname(page.path, `${pageSource}.path`);
    }
    if (page.routeId !== undefined) {
      assertRuntimeString(page.routeId, `${pageSource}.routeId`);
    }
    if (page.componentModel !== undefined) {
      assertComponentModel(page.componentModel, `${pageSource}.componentModel`);
    }
    if (page.mount !== undefined) {
      assertRuntimeString(page.mount, `${pageSource}.mount`);
    }
    if (page.ppr !== undefined) {
      assertPprPageRuntime(page.ppr, `${pageSource}.ppr`);
      assertPprPageRuntimeContract(page, pageSource);
    }
  }
}

function assertFrameworkDocumentShell(value: unknown, source: string): void {
  assertObject(value, source);
  for (const key of [
    "beforeContent",
    "betweenContentAndData",
    "afterData",
  ] as const) {
    if (typeof value[key] !== "string") {
      throw new Error(`[evjs] ${source}.${key} must be a string.`);
    }
  }
}

function createRoutesFromFrameworkPages(
  pages: Record<string, unknown>,
): FrameworkRouteRuntime[] {
  return Object.entries(pages).flatMap(([pageId, page]) => {
    if (!isRecord(page)) return [];
    if (typeof page.path !== "string" || typeof page.routeId !== "string") {
      return [];
    }
    return [
      {
        id: page.routeId,
        path: page.path,
        pageId,
      },
    ];
  });
}

function assertPageRendering(value: unknown, source: string): void {
  assertObject(value, source);
  assertComponentModel(value.component, `${source}.component`);
  assertHtmlRendering(value.html, `${source}.html`);
  if (value.prerender !== undefined) {
    assertPrerenderMode(value.prerender, `${source}.prerender`);
  }
  if (typeof value.streaming !== "boolean") {
    throw new Error(`[evjs] ${source}.streaming must be a boolean.`);
  }
  assertHydrationMode(value.hydrate, `${source}.hydrate`);
}

function assertPprPageRuntime(value: unknown, source: string): void {
  assertObject(value, source);
  assertPprDeliveryMode(value.delivery, `${source}.delivery`);
  assertAssetGroup(value.shell, `${source}.shell`);
  assertObject(value.regions, `${source}.regions`);
  for (const [name, region] of Object.entries(value.regions)) {
    assertRuntimeBuildIdentifierKey(name, `${source}.regions`);
    const regionSource = `${source}.regions.${name}`;
    assertObject(region, regionSource);
    assertRuntimeString(region.id, `${regionSource}.id`);
    if (region.id !== name) {
      throw new Error(
        `[evjs] ${regionSource}.id must match region key "${name}".`,
      );
    }
    assertAssetGroup(region.assets, `${regionSource}.assets`);
    if (region.cache !== undefined) {
      assertPprRegionCache(region.cache, `${regionSource}.cache`);
    }
  }
}

function assertPprPageRuntimeContract(
  page: Record<string, unknown>,
  source: string,
): void {
  if (page.ppr === undefined) return;
  const rendering = page.rendering;
  if (!isRecord(rendering) || !isRecord(page.ppr)) return;

  if (page.componentModel === "rsc" || rendering.component === "rsc") {
    throw new Error(`[evjs] ${source}.ppr is not supported for RSC pages.`);
  }
  if (page.render !== "ssr") {
    throw new Error(`[evjs] ${source}.render must be "ssr" for PPR pages.`);
  }
  if (rendering.component !== "server") {
    throw new Error(
      `[evjs] ${source}.rendering.component must be "server" for PPR pages.`,
    );
  }
  if (rendering.html !== "partial") {
    throw new Error(
      `[evjs] ${source}.rendering.html must be "partial" for PPR pages.`,
    );
  }
  if (rendering.prerender !== "partial") {
    throw new Error(
      `[evjs] ${source}.rendering.prerender must be "partial" for PPR pages.`,
    );
  }
  const streams = page.ppr.delivery === "stream";
  if (rendering.streaming !== streams) {
    throw new Error(
      `[evjs] ${source}.rendering.streaming must be ${String(streams)} when ${source}.ppr.delivery is "${page.ppr.delivery}".`,
    );
  }
  if (rendering.hydrate !== "none") {
    throw new Error(
      `[evjs] ${source}.rendering.hydrate must be "none" for PPR pages.`,
    );
  }
}

function assertFrameworkRuntimeRoutes(
  value: unknown[],
  source: string,
  pages: Record<string, unknown>,
): void {
  const idOwners = new Map<string, string>();
  const pathOwners = new Map<string, { path: string; source: string }>();
  const shapeOwners = new Map<string, { path: string; source: string }>();

  value.forEach((route, index) => {
    const routeSource = `${source}[${index}]`;
    assertObject(route, routeSource);
    assertRuntimeString(route.id, `${routeSource}.id`);
    assertUniqueRuntimeRouteId(route.id, `${routeSource}.id`, idOwners);
    assertRuntimePathname(route.path, `${routeSource}.path`, true);
    const path = route.path as string;
    assertPageRouteParamSegments(path, `${routeSource}.path`);
    assertUniquePageRoutePath(path, `${routeSource}.path`, pathOwners);
    assertUniquePageRouteShape(path, `${routeSource}.path`, shapeOwners);
    const page = assertOptionalPageReference(
      route.pageId,
      `${routeSource}.pageId`,
      pages,
    );
    if (page) {
      assertPageRouteContract(route, page, routeSource);
    }
  });
}

function assertFrameworkRuntimeRenderers(
  value: Record<string, unknown>,
  source: string,
  pages: Record<string, unknown>,
  routes: unknown[],
): void {
  const routesById = createRouteRuntimeMap(routes);
  for (const [name, renderer] of Object.entries(value)) {
    assertRuntimeBuildIdentifierKey(name, source);
    const rendererSource = `${source}.${name}`;
    assertObject(renderer, rendererSource);
    assertServerRendererKind(renderer.kind, `${rendererSource}.kind`);
    assertAssetGroup(renderer.assets, `${rendererSource}.assets`);
    assertServerRendererOwner(
      renderer.owner,
      `${rendererSource}.owner`,
      renderer.kind,
      pages,
      routesById,
    );
  }
}

function assertFrameworkRuntimeRsc(
  value: unknown,
  source: string,
  pages: Record<string, unknown>,
): void {
  assertObject(value, source);
  if (value.pages !== undefined) {
    assertObject(value.pages, `${source}.pages`);
    for (const [name, page] of Object.entries(value.pages)) {
      const pageSource = `${source}.pages.${name}`;
      assertObject(page, pageSource);
      assertAssetGroup(page.assets, `${pageSource}.assets`);
      assertOptionalPageReference(name, pageSource, pages);
      const frameworkPage = pages[name];
      if (
        isRecord(frameworkPage) &&
        frameworkPage.componentModel !== "rsc" &&
        isRecord(frameworkPage.rendering) &&
        frameworkPage.rendering.component !== "rsc"
      ) {
        throw new Error(
          `[evjs] ${pageSource} requires ${source.replace(/\.rsc$/, "")}.routing.pages.${name}.componentModel to be "rsc".`,
        );
      }
      assertRuntimeString(page.renderer, `${pageSource}.renderer`);
      if (page.routeId !== undefined) {
        assertRuntimeString(page.routeId, `${pageSource}.routeId`);
      }
    }
  }
  if (value.clientReferenceManifest !== undefined) {
    assertObject(
      value.clientReferenceManifest,
      `${source}.clientReferenceManifest`,
    );
  }
}

function assertOptionalPageReference(
  value: unknown,
  source: string,
  pages: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  assertRuntimeString(value, source);
  if (!Object.hasOwn(pages, value)) {
    throw new Error(
      `[evjs] ${source} "${value}" does not match any runtime.routing.pages entry.`,
    );
  }
  const page = pages[value];
  return isRecord(page) ? page : undefined;
}

function assertPageRouteContract(
  route: Record<string, unknown>,
  page: Record<string, unknown>,
  routeSource: string,
): void {
  if (
    typeof page.path === "string" &&
    normalizeRoutePathname(route.path as string) !==
      normalizeRoutePathname(page.path)
  ) {
    throw new Error(
      `[evjs] ${routeSource}.path "${route.path as string}" must match runtime.routing.pages.${route.pageId as string}.path "${page.path}".`,
    );
  }
}

function assertUniqueRuntimeRouteId(
  id: string,
  source: string,
  idOwners: Map<string, string>,
): void {
  const existingSource = idOwners.get(id);
  if (existingSource) {
    throw new Error(
      `[evjs] ${source} duplicates ${existingSource} "${id}". Route ids must be unique.`,
    );
  }
  idOwners.set(id, source);
}

function assertUniquePageRoutePath(
  path: string,
  source: string,
  pathOwners: Map<string, { path: string; source: string }>,
): void {
  const normalizedPath = normalizeRoutePathname(path);
  const existing = pathOwners.get(normalizedPath);
  if (existing) {
    throw new Error(
      `[evjs] ${source} duplicates ${existing.source} "${existing.path}". Page route paths must be unique.`,
    );
  }
  pathOwners.set(normalizedPath, { path, source });
}

function assertUniquePageRouteShape(
  path: string,
  source: string,
  shapeOwners: Map<string, { path: string; source: string }>,
): void {
  const shape = pageRoutePathShapeFromPath(path);
  const existing = shapeOwners.get(shape);
  if (existing) {
    throw new Error(
      `[evjs] ${source} has the same route shape as ${existing.source} "${existing.path}". Use one page route per URL shape.`,
    );
  }
  shapeOwners.set(shape, { path, source });
}

function assertPageRouteParamSegments(path: string, source: string): void {
  const error = getPageRouteParamSegmentValidationError(path);
  if (!error) return;
  throw new Error(
    `[evjs] ${source} ${formatPageRouteParamSegmentError(error)}`,
  );
}

function formatPageRouteParamSegmentError(
  error: PageRouteParamSegmentValidationError,
): string {
  if (error.error === "empty") {
    return `contains dynamic segment "${error.segment}" without a param name.`;
  }
  if (error.error === "reserved") {
    return `uses reserved dynamic param name "${error.name}" in segment "${error.segment}". Use a safe application-specific name.`;
  }
  if (error.error === "duplicate") {
    return `uses duplicate dynamic param name "${error.name}" in segment "${error.segment}". Use unique param names within one route path.`;
  }
  if (error.error === "star-wildcard") {
    return 'uses "*" as a wildcard segment. Use "$" for page route splats.';
  }
  return `contains more than one wildcard segment "${error.segment}". Use at most one wildcard segment in a route path.`;
}

function createRouteRuntimeMap(
  routes: unknown[],
): Map<string, Record<string, unknown>> {
  const byId = new Map<string, Record<string, unknown>>();
  for (const route of routes) {
    if (!isRecord(route) || typeof route.id !== "string") continue;
    byId.set(route.id, route);
  }
  return byId;
}

function assertServerRendererOwner(
  value: unknown,
  source: string,
  kind: unknown,
  pages: Record<string, unknown>,
  routesById: Map<string, Record<string, unknown>>,
): void {
  if (value === undefined) {
    if (kind === "ppr-region") {
      throw new Error(`[evjs] ${source} is required for ppr-region renderers.`);
    }
    return;
  }

  assertObject(value, source);
  const supportedKeys = new Set(["pageId", "routeId", "regionId"]);
  for (const key of Object.keys(value)) {
    if (supportedKeys.has(key)) continue;
    throw new Error(
      `[evjs] ${source}.${key} is not supported for server renderers. Use pageId, routeId, or regionId.`,
    );
  }
  if (value.pageId !== undefined) {
    assertOptionalPageReference(value.pageId, `${source}.pageId`, pages);
  }
  if (value.routeId !== undefined) {
    assertRuntimeString(value.routeId, `${source}.routeId`);
    const route = routesById.get(value.routeId);
    if (!route) {
      throw new Error(
        `[evjs] ${source}.routeId "${value.routeId}" does not match any runtime.routing.routes entry.`,
      );
    }
  }
  if (value.regionId !== undefined) {
    assertRuntimeString(value.regionId, `${source}.regionId`);
  }
}

function assertAssetGroup(value: unknown, source: string): void {
  assertObject(value, source);
  assertStringArray(value.js, `${source}.js`);
  assertStringArray(value.css, `${source}.css`);
}

function assertStringArray(value: unknown, source: string): void {
  if (!Array.isArray(value)) {
    throw new Error(`[evjs] ${source} must be an array.`);
  }
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error(`[evjs] ${source} must contain only non-empty strings.`);
    }
    if (item.trim() !== item) {
      throw new Error(
        `[evjs] ${source} item "${item}" must not contain leading or trailing whitespace.`,
      );
    }
  }
}

function assertRenderMode(value: unknown, source: string): void {
  if (value === "csr" || value === "ssr" || value === "ssg") return;
  throw new Error(`[evjs] ${source} must be "csr", "ssr", or "ssg".`);
}

function assertComponentModel(value: unknown, source: string): void {
  if (value === "client" || value === "server" || value === "rsc") return;
  throw new Error(`[evjs] ${source} must be "client", "server", or "rsc".`);
}

function assertHtmlRendering(value: unknown, source: string): void {
  if (
    value === "client" ||
    value === "server" ||
    value === "static" ||
    value === "partial"
  ) {
    return;
  }
  throw new Error(
    `[evjs] ${source} must be "client", "server", "static", or "partial".`,
  );
}

function assertPrerenderMode(value: unknown, source: string): void {
  if (value === "full" || value === "partial") return;
  throw new Error(`[evjs] ${source} must be "full" or "partial".`);
}

function assertHydrationMode(value: unknown, source: string): void {
  if (value === "none" || value === "load") return;
  throw new Error(`[evjs] ${source} must be "none" or "load".`);
}

function assertPprDeliveryMode(value: unknown, source: string): void {
  if (value === "merge" || value === "stream") return;
  throw new Error(`[evjs] ${source} must be "merge" or "stream".`);
}

function assertPprRegionCache(value: unknown, source: string): void {
  if (value === "no-store") return;
  if (!isRecord(value)) {
    throw new Error(
      `[evjs] ${source} must be "no-store" or an object with a positive integer revalidate.`,
    );
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "revalidate") {
    throw new Error(`[evjs] ${source} can only contain revalidate.`);
  }
  if (
    typeof value.revalidate !== "number" ||
    !Number.isInteger(value.revalidate) ||
    value.revalidate <= 0
  ) {
    throw new Error(
      `[evjs] ${source}.revalidate must be a positive integer number of seconds.`,
    );
  }
}

function assertServerRendererKind(value: unknown, source: string): void {
  if (
    value === "page-server" ||
    value === "ppr-shell" ||
    value === "ppr-region" ||
    value === "rsc-page"
  ) {
    return;
  }
  throw new Error(
    `[evjs] ${source} must be "page-server", "ppr-shell", "ppr-region", or "rsc-page".`,
  );
}

function assertRuntimeBuildIdentifierKey(key: string, source: string): void {
  if (!isBuildIdentifier(key)) {
    throw new Error(
      `[evjs] ${source} key "${key}" must contain only ${BUILD_IDENTIFIER_DESCRIPTION}.`,
    );
  }
  if (key.trim() !== key) {
    throw new Error(
      `[evjs] ${source} key "${key}" must not contain leading or trailing whitespace.`,
    );
  }
}

function assertRuntimePathname(
  value: unknown,
  source: string,
  required = false,
): void {
  if (value === undefined) {
    if (required) {
      throw new Error(`[evjs] ${source} must be a non-empty pathname.`);
    }
    return;
  }
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`[evjs] ${source} must be a non-empty pathname.`);
  }
  if (value.trim() !== value) {
    throw new Error(
      `[evjs] ${source} must not contain leading or trailing whitespace.`,
    );
  }

  const error = getPathPatternValidationError(value);
  if (error) {
    throw new Error(`[evjs] ${source} ${formatRuntimePathnameError(error)}`);
  }
}

function assertRuntimeEndpoint(
  value: unknown,
  source: string,
  required = false,
): void {
  if (value === undefined) {
    if (required) {
      throw new Error(`[evjs] ${source} must be a non-empty endpoint.`);
    }
    return;
  }
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`[evjs] ${source} must be a non-empty endpoint.`);
  }
  if (value.trim() !== value) {
    throw new Error(
      `[evjs] ${source} must not contain leading or trailing whitespace.`,
    );
  }
  if (value.startsWith("/")) {
    throw new Error(`[evjs] ${source} must not start with "/".`);
  }

  const error = getPathPatternValidationError(`/${value}`);
  if (error) {
    throw new Error(`[evjs] ${source} ${formatRuntimePathnameError(error)}`);
  }
  const segmentError = getConcreteRuntimePathSegmentValidationError(value);
  if (segmentError) {
    throw new Error(
      `[evjs] ${source} ${formatConcreteRuntimePathSegmentValidationError(segmentError)}`,
    );
  }
}

function assertConcreteRuntimePathSegments(
  value: unknown,
  source: string,
): void {
  if (typeof value !== "string") return;
  const segmentError = getConcreteRuntimePathSegmentValidationError(value);
  if (segmentError) {
    throw new Error(
      `[evjs] ${source} ${formatConcreteRuntimePathSegmentValidationError(segmentError)}`,
    );
  }
}

function assertRuntimeTransportBaseUrl(value: unknown, source: string): void {
  if (value === undefined) return;

  const error = getUrlStringValidationError(value, {
    baseUrl: "http://evjs.local/",
  });
  if (error) {
    throw new Error(
      `[evjs] ${source} ${formatRuntimeTransportBaseUrlError(error)}`,
    );
  }
}

function formatRuntimeTransportBaseUrlError(
  error: UrlStringValidationError,
): string {
  switch (error) {
    case "empty":
      return "must be a non-empty URL string.";
    case "whitespace":
      return "must not contain leading or trailing whitespace.";
    case "invalid-url":
      return "must be a valid URL string.";
  }
}

function formatRuntimePathnameError(error: PathPatternValidationError): string {
  switch (error) {
    case "empty":
      return "must be a non-empty pathname.";
    case "missing-leading-slash":
      return 'must start with "/".';
    case "whitespace":
      return "must not contain whitespace.";
    case "query-or-hash":
      return "must not include a query string or hash.";
  }
}
