import { normalizeRoutePathname } from "@evjs/shared";
import {
  assertManifestAssetGroup as assertAssetGroup,
  assertManifestBuildIdentifier as assertBuildIdentifier,
  assertManifestPageRenderingComponent as assertComponentModel,
  assertManifestConcreteRuntimePathSegments as assertConcreteRuntimePathSegments,
  assertManifestObject,
  assertPageMetadata,
  assertManifestPageRendering as assertPageRendering,
  assertManifestPageRouteParamSegments as assertPageRouteParamSegments,
  assertManifestPprDeliveryMode as assertPprDeliveryMode,
  assertManifestPprRegionCache as assertPprRegionCache,
  assertManifestRenderMode as assertRenderMode,
  assertManifestBuildIdentifierKey as assertRuntimeBuildIdentifierKey,
  assertManifestEndpoint as assertRuntimeEndpoint,
  assertManifestPathname as assertRuntimePathname,
  assertManifestTrimmedString as assertRuntimeString,
  assertManifestTransportBaseUrl as assertRuntimeTransportBaseUrl,
  assertManifestUniquePageRoutePath as assertUniquePageRoutePath,
  assertManifestUniquePageRouteShape as assertUniquePageRouteShape,
  assertManifestUniqueRouteId as assertUniqueRuntimeRouteId,
} from "@evjs/shared/manifest";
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
  assertManifestObject(value, source);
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
