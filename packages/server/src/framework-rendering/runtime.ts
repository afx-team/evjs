import {
  BUILD_IDENTIFIER_DESCRIPTION,
  isBuildIdentifier,
  isHeadersInit,
  isHttpBodyStatus,
  isTextHtmlContentType,
  pageRoutePathMatches,
  type RscFlightRequestPageUrlError,
  resolveRscFlightRequestPageUrl,
  TEXT_HTML_UTF8_CONTENT_TYPE,
} from "@evjs/shared";
import { textResponse } from "../shared/responses.js";
import { isRecord } from "../shared/validation.js";
import {
  createFrameworkErrorResponse,
  reportFrameworkError,
} from "./errors.js";
import {
  createPprStreamErrorPatch,
  createPprStreamPatch,
  escapeHtmlCommentText,
  extractPprRegionFragment,
  findPprRegionPlaceholderRange,
  replacePprRegionPlaceholder,
  splitHtmlForPprStream,
} from "./ppr-html.js";
import {
  applyPprPageCacheHeaders,
  applyPprRegionCache,
  createPprRegionCacheKey,
  readPprRegionCache,
  requestAllowsSharedPprCache,
  responseAllowsSharedPprCache,
  schedulePprRegionRevalidation,
} from "./ppr-region-cache.js";
import {
  createRouteHtmlDocumentPath,
  isStaticPagePath,
  matchFrameworkPageRoute,
  pageUrlMatchesPage,
  toRuntimePathname,
  withoutResponseBody,
} from "./rsc-flight.js";
import type {
  FrameworkPageRuntime,
  FrameworkRenderCoordinatorOptions,
  FrameworkRuntime,
  FrameworkServerModuleLoader,
  FrameworkServerOptions,
  ModuleRenderCoordinatorOptions,
  PprCachePolicy,
  ServerRenderContext,
  ServerRenderCoordinator,
  ServerRendererModule,
  ServerRendererRegistry,
  ServerRendererRegistryEntry,
  ServerRenderHandler,
  ServerRenderResult,
} from "./runtime-contracts.js";
import {
  assertFrameworkRuntime,
  assertFunction,
  assertOptionalFunction,
  assertOptionalRenderCoordinator,
  assertRendererRegistry,
  getFrameworkRuntimePages,
  getFrameworkRuntimeRoutes,
} from "./runtime-validation.js";

export { handleRscFlightRequest } from "./rsc-flight.js";

export type {
  FrameworkAssetGroup,
  FrameworkPageRuntime,
  FrameworkPprPageRuntime,
  FrameworkPprRegionRuntime,
  FrameworkRenderCoordinatorOptions,
  FrameworkRouteRuntime,
  FrameworkRscPageRuntime,
  FrameworkRscRuntime,
  FrameworkRuntime,
  FrameworkRuntimeOwner,
  FrameworkRuntimeRouting,
  FrameworkRuntimeServer,
  FrameworkRuntimeTransport,
  FrameworkServerModuleLoader,
  FrameworkServerOptions,
  FrameworkServerRenderer,
  FrameworkServerRendererKind,
  FrameworkServerRuntime,
  ModuleRenderCoordinatorOptions,
  PprRegionCache,
  PprRegionCacheEntry,
  PprRuntimeOptions,
  RscCoordinator,
  RscFlightContext,
  RscFlightHandler,
  ServerModuleRenderHandler,
  ServerRenderContext,
  ServerRenderCoordinator,
  ServerRendererModule,
  ServerRendererRegistry,
  ServerRendererRegistryEntry,
  ServerRenderHandler,
  ServerRenderResult,
} from "./runtime-contracts.js";
export {
  assertFrameworkRuntime,
  getFrameworkRuntimePages,
  getFrameworkRuntimeRoutes,
} from "./runtime-validation.js";

interface PprRegionMatch {
  pageId: string;
  regionId: string;
  pageUrl?: string;
}

interface PprRegionNormalizeOptions {
  readBody: boolean;
}
export function createModuleRenderCoordinator(
  options: ModuleRenderCoordinatorOptions,
): ServerRenderCoordinator {
  assertModuleRenderCoordinatorOptions(options);

  const moduleCache = new Map<string, Promise<ServerRendererModule>>();
  const fallback = options.fallback
    ? normalizeRenderCoordinator(options.fallback)
    : undefined;

  return {
    async match(ctx) {
      const renderer = findRenderer(ctx, options.renderers);
      if (renderer) return ctx;
      if (!fallback) return undefined;
      return fallback.match ? fallback.match(ctx) : ctx;
    },
    async render(ctx) {
      const renderer = findRenderer(ctx, options.renderers);
      if (!renderer) {
        if (fallback) return fallback.render(ctx);
        return textResponse(
          "No framework server renderer matched request",
          404,
        );
      }

      const module = await loadRendererModule(
        renderer.name,
        renderer.entry,
        moduleCache,
      );
      const rendererSource = `Server renderer "${renderer.name}"`;
      const namedRender = getNamedModuleRenderFunction(module);
      if (namedRender) {
        const result = await namedRender(ctx);
        if (!isServerRenderResult(result)) {
          return invalidServerRenderResult(rendererSource);
        }
        return result;
      }

      const adapterResult = options.renderModule
        ? await options.renderModule(module, ctx, renderer)
        : undefined;
      if (adapterResult !== undefined) {
        if (!isServerRenderResult(adapterResult)) {
          return invalidServerRenderResult(rendererSource);
        }
        return adapterResult;
      }

      const render = getDefaultModuleRenderFunction(module);
      if (!render) {
        return textResponse(
          `[evjs] Server renderer "${renderer.name}" must export render(ctx) or default(ctx). React component SSR requires a React server render adapter.`,
          501,
        );
      }

      const result = await render(ctx);
      if (!isServerRenderResult(result)) {
        return invalidServerRenderResult(rendererSource);
      }

      return result;
    },
  };
}

export function createFrameworkRenderCoordinator(
  options: FrameworkRenderCoordinatorOptions,
): ServerRenderCoordinator {
  assertFrameworkRenderCoordinatorOptions(options);

  return createModuleRenderCoordinator({
    renderers: createRendererRegistryFromRuntime(
      options.runtime,
      options.loadModule,
    ),
    renderModule: options.renderModule,
    fallback: options.fallback,
  });
}

function assertModuleRenderCoordinatorOptions(
  value: unknown,
): asserts value is ModuleRenderCoordinatorOptions {
  if (!isRecord(value)) {
    throw new Error(
      "[evjs] createModuleRenderCoordinator() options must be an object.",
    );
  }

  assertRendererRegistry(
    value.renderers,
    "createModuleRenderCoordinator() renderers",
  );
  assertOptionalFunction(
    value.renderModule,
    "createModuleRenderCoordinator() renderModule",
  );
  assertOptionalRenderCoordinator(
    value.fallback,
    "createModuleRenderCoordinator() fallback",
  );
}

function assertFrameworkRenderCoordinatorOptions(
  value: unknown,
): asserts value is FrameworkRenderCoordinatorOptions {
  if (!isRecord(value)) {
    throw new Error(
      "[evjs] createFrameworkRenderCoordinator() options must be an object.",
    );
  }

  assertFrameworkRuntime(
    value.runtime,
    "createFrameworkRenderCoordinator() runtime",
  );
  assertFunction(
    value.loadModule,
    "createFrameworkRenderCoordinator() loadModule",
  );
  assertOptionalFunction(
    value.renderModule,
    "createFrameworkRenderCoordinator() renderModule",
  );
  assertOptionalRenderCoordinator(
    value.fallback,
    "createFrameworkRenderCoordinator() fallback",
  );
}

export async function handleFrameworkRenderRequest(
  options: FrameworkServerOptions,
  request: Request,
): Promise<Response | undefined> {
  if (!options.render) return undefined;
  if (request.method !== "GET" && request.method !== "HEAD") return undefined;
  const allowed = await runPageRenderRequestGuard(options, request);
  if (allowed instanceof Response) {
    return request.method === "HEAD" ? withoutResponseBody(allowed) : allowed;
  }
  if (!allowed) {
    return undefined;
  }

  const url = new URL(request.url);
  const pages = getFrameworkRuntimePages(options.runtime);
  const route = matchFrameworkPageRoute(options.runtime, url.pathname);
  const pageId = route?.pageId;
  const page = pageId ? pages[pageId] : undefined;

  if (!route && !page) return undefined;

  const ctx: ServerRenderContext = {
    request,
    runtime: options.runtime,
    pageUrl: url.toString(),
    route,
    page,
    pageId,
  };
  const coordinator = normalizeRenderCoordinator(options.render);
  const match = await runServerRenderMatch(
    coordinator,
    ctx,
    "Framework render coordinator",
  );
  if (match instanceof Response) {
    return request.method === "HEAD" ? withoutResponseBody(match) : match;
  }
  if (!match) return undefined;

  const response = await runServerRender(
    coordinator,
    match,
    "Framework render coordinator",
  );
  return renderPprPageResponse(options, request, match, response, coordinator);
}

async function runPageRenderRequestGuard(
  options: FrameworkServerOptions,
  request: Request,
): Promise<boolean | Response> {
  if (!options.allowPageRenderRequest) return true;
  try {
    const allowed = await options.allowPageRenderRequest(request);
    if (typeof allowed === "boolean" || allowed instanceof Response) {
      return allowed;
    }
    return textResponse(
      "[evjs] framework.allowPageRenderRequest must return a boolean or Response.",
      500,
    );
  } catch (error) {
    return createFrameworkErrorResponse(
      "framework.allowPageRenderRequest failed",
      error,
    );
  }
}

async function runServerRenderMatch(
  coordinator: ServerRenderCoordinator,
  ctx: ServerRenderContext,
  source: string,
): Promise<ServerRenderContext | undefined | Response> {
  try {
    return toServerRenderMatch(
      coordinator.match ? await coordinator.match(ctx) : ctx,
      source,
    );
  } catch (error) {
    return createFrameworkErrorResponse(`${source} match failed`, error);
  }
}

async function runServerRender(
  coordinator: ServerRenderCoordinator,
  ctx: ServerRenderContext,
  source: string,
): Promise<Response> {
  try {
    return toResponse(await coordinator.render(ctx), source);
  } catch (error) {
    return createFrameworkErrorResponse(`${source} render failed`, error);
  }
}

export async function handlePprRegionRequest(
  options: FrameworkServerOptions,
  request: Request,
): Promise<Response | undefined> {
  if (!options.render) return undefined;
  if (request.method !== "GET" && request.method !== "HEAD") return undefined;

  const url = new URL(request.url);
  let match: PprRegionMatch | undefined;
  try {
    match = matchPprRegion(options.runtime, url.pathname);
    if (match) {
      match = withPprRegionPageUrl(options.runtime, match, url);
    }
  } catch (error) {
    if (error instanceof PprRegionRequestError) {
      const response = textResponse(error.message, 400);
      return request.method === "HEAD"
        ? withoutResponseBody(response)
        : response;
    }
    throw error;
  }
  if (!match) return undefined;

  const page = getFrameworkRuntimePages(options.runtime)[match.pageId];
  if (!page?.ppr) return undefined;
  const region = page.ppr?.regions[match.regionId];
  if (!region) return undefined;
  const coordinator = normalizeRenderCoordinator(options.render);
  let response: Response | undefined;
  try {
    response = await renderPprRegionResponse(
      options,
      request,
      match,
      coordinator,
    );
  } catch (error) {
    response = createFrameworkErrorResponse(
      "PPR region response failed",
      error,
    );
  }
  return request.method === "HEAD" && response
    ? withoutResponseBody(response)
    : response;
}

async function renderPprPageResponse(
  options: FrameworkServerOptions,
  request: Request,
  ctx: ServerRenderContext,
  response: Response,
  coordinator: ServerRenderCoordinator,
): Promise<Response> {
  const pageId = ctx.pageId;
  const page = pageId
    ? getFrameworkRuntimePages(options.runtime)[pageId]
    : undefined;
  if (!pageId || !page?.ppr) {
    return request.method === "HEAD" ? withoutResponseBody(response) : response;
  }

  const contentType = response.headers.get("Content-Type") ?? "";
  if (!isTextHtmlContentType(contentType)) {
    return request.method === "HEAD" ? withoutResponseBody(response) : response;
  }

  if (request.method === "HEAD") {
    const headers = new Headers(response.headers);
    removeStaleBodyHeaders(headers);
    headers.set("Content-Type", TEXT_HTML_UTF8_CONTENT_TYPE);
    // Region responses are not rendered for HEAD, so their runtime cache
    // safety cannot be verified before publishing the page headers.
    applyPprPageCacheHeaders(headers, page, options, false);
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  try {
    if (page.ppr.delivery === "stream") {
      return await renderPprStreamingPageResponse(
        options,
        request,
        pageId,
        response,
        coordinator,
      );
    }
    return await renderPprMergedPageResponse(
      options,
      request,
      pageId,
      response,
      coordinator,
    );
  } catch (error) {
    return createFrameworkErrorResponse(
      "PPR page response composition failed",
      error,
    );
  }
}

async function renderPprMergedPageResponse(
  options: FrameworkServerOptions,
  request: Request,
  pageId: string,
  response: Response,
  coordinator: ServerRenderCoordinator,
): Promise<Response> {
  const page = getFrameworkRuntimePages(options.runtime)[pageId];
  if (!page?.ppr) return response;

  let html = await response.text();
  let changed = false;
  let regionsAllowSharedCache = true;

  const regionIds = Object.keys(page.ppr.regions);
  const regionResponses = await Promise.all(
    regionIds.map(async (regionId) => ({
      regionId,
      response: await renderPprRegionResponse(
        options,
        request,
        { pageId, regionId, pageUrl: request.url },
        coordinator,
      ),
    })),
  );

  for (const { regionId, response: regionResponse } of regionResponses) {
    if (
      regionResponse &&
      !responseAllowsSharedPprCache(regionResponse.headers)
    ) {
      regionsAllowSharedCache = false;
    }
    if (!isPatchablePprRegionResponse(regionResponse)) continue;

    const nextHtml = replacePprRegionPlaceholder(
      html,
      regionId,
      await regionResponse.text(),
    );
    if (nextHtml !== html) {
      html = nextHtml;
      changed = true;
    }
  }

  const headers = new Headers(response.headers);
  removeStaleBodyHeaders(headers);
  headers.set("Content-Type", TEXT_HTML_UTF8_CONTENT_TYPE);
  applyPprPageCacheHeaders(
    headers,
    page,
    options,
    requestAllowsSharedPprCache(request) && regionsAllowSharedCache,
  );
  if (!changed) {
    return new Response(html, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  headers.set("x-evjs-ppr", "merged");
  return new Response(html, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function renderPprStreamingPageResponse(
  options: FrameworkServerOptions,
  request: Request,
  pageId: string,
  response: Response,
  coordinator: ServerRenderCoordinator,
): Promise<Response> {
  const page = getFrameworkRuntimePages(options.runtime)[pageId];
  if (!page?.ppr) return response;

  const html = await response.text();
  const { head, tail } = splitHtmlForPprStream(html);
  const headers = new Headers(response.headers);
  removeStaleBodyHeaders(headers);
  headers.set("Content-Type", TEXT_HTML_UTF8_CONTENT_TYPE);
  // Streaming starts before region responses resolve, so private region
  // headers cannot be known before the page headers are committed.
  applyPprPageCacheHeaders(headers, page, options, false);
  headers.set("x-evjs-ppr", "stream");

  const encoder = new TextEncoder();
  const regionIds = Object.keys(page.ppr?.regions ?? {});
  const canStreamOutOfOrder =
    regionIds.length <= 1 ||
    regionIds.every(
      (regionId) => findPprRegionPlaceholderRange(html, regionId) !== undefined,
    );

  const renderRegionChunk = async (
    regionId: string,
  ): Promise<string | undefined> => {
    try {
      const regionResponse = await renderPprRegionResponse(
        options,
        request,
        { pageId, regionId, pageUrl: request.url },
        coordinator,
      );
      if (!isPatchablePprRegionResponse(regionResponse)) return undefined;

      const fragment = await regionResponse.text();
      return createPprStreamPatch(regionId, fragment);
    } catch (error) {
      const comment = `<!-- ${escapeHtmlCommentText(
        reportFrameworkError(`PPR region "${regionId}" failed`, error),
      )} -->`;
      return `${comment}${createPprStreamErrorPatch(regionId)}`;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(head));

      if (canStreamOutOfOrder) {
        await Promise.all(
          regionIds.map(async (regionId) => {
            const chunk = await renderRegionChunk(regionId);
            if (chunk) {
              controller.enqueue(encoder.encode(chunk));
            }
          }),
        );
      } else {
        // Start all region renders concurrently, then emit in declared order
        // so positional Suspense fallbacks match their intended region.
        const chunkPromises = regionIds.map((regionId) =>
          renderRegionChunk(regionId),
        );
        for (const chunkPromise of chunkPromises) {
          const chunk = await chunkPromise;
          if (chunk) {
            controller.enqueue(encoder.encode(chunk));
          }
        }
      }

      controller.enqueue(encoder.encode(tail));
      controller.close();
    },
  });

  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function renderPprRegionResponse(
  options: FrameworkServerOptions,
  request: Request,
  match: PprRegionMatch,
  coordinator: ServerRenderCoordinator,
): Promise<Response | undefined> {
  const page = getFrameworkRuntimePages(options.runtime)[match.pageId];
  if (!page?.ppr) return undefined;
  const region = page.ppr?.regions[match.regionId];
  if (!region) return undefined;
  const cachePolicy = region.cache ?? "no-store";
  const cacheKey = createPprRegionCacheKey(request, match);
  const allowSharedCache = requestAllowsSharedPprCache(request);
  const cached = allowSharedCache
    ? await readPprRegionCache(options, cacheKey, cachePolicy)
    : undefined;
  if (cached) {
    if (cached.state === "stale" && request.method !== "HEAD") {
      schedulePprRegionRevalidation(options, cacheKey, () =>
        refreshPprRegionCache(
          options,
          request,
          match,
          coordinator,
          cacheKey,
          cachePolicy,
        ),
      );
    }
    return cached.response;
  }

  const response = await renderFreshPprRegionResponse(
    options,
    request,
    match,
    coordinator,
  );
  if (!response) return undefined;

  return applyPprRegionCache(options, cacheKey, cachePolicy, response, {
    allowSharedCache,
    store: request.method !== "HEAD",
  });
}

async function refreshPprRegionCache(
  options: FrameworkServerOptions,
  request: Request,
  match: PprRegionMatch,
  coordinator: ServerRenderCoordinator,
  cacheKey: string,
  cachePolicy: PprCachePolicy,
): Promise<void> {
  const freshResponse = await renderFreshPprRegionResponse(
    options,
    request,
    match,
    coordinator,
  );
  if (!freshResponse) return;

  await applyPprRegionCache(options, cacheKey, cachePolicy, freshResponse, {
    allowSharedCache: true,
    store: true,
  });
}

async function renderFreshPprRegionResponse(
  options: FrameworkServerOptions,
  request: Request,
  match: PprRegionMatch,
  coordinator: ServerRenderCoordinator,
): Promise<Response | undefined> {
  const page = getFrameworkRuntimePages(options.runtime)[match.pageId];
  if (!page?.ppr) return undefined;
  const ctx: ServerRenderContext = {
    request,
    runtime: options.runtime,
    pageUrl: match.pageUrl,
    page,
    pageId: match.pageId,
    regionId: match.regionId,
  };
  const renderMatch = await runServerRenderMatch(
    coordinator,
    ctx,
    "PPR region render coordinator",
  );
  if (renderMatch instanceof Response) {
    return request.method === "HEAD"
      ? withoutResponseBody(renderMatch)
      : renderMatch;
  }
  if (!renderMatch) return undefined;

  return normalizePprRegionResponse(
    match,
    await runServerRender(
      coordinator,
      renderMatch,
      "PPR region render coordinator",
    ),
    {
      readBody: request.method !== "HEAD",
    },
  );
}

function withPprRegionPageUrl(
  runtime: FrameworkRuntime,
  match: PprRegionMatch,
  url: URL,
): PprRegionMatch {
  const page = getFrameworkRuntimePages(runtime)[match.pageId];
  const explicitPageUrl = resolvePprRegionPageUrl(url);
  const pageUrl =
    explicitPageUrl ?? inferStaticPprRegionPageUrl(runtime, match, page, url);
  if (!pageUrl && shouldRequirePprRegionPageUrl(runtime, match, page)) {
    throw new PprRegionRequestError(
      `[evjs] PPR region request url is required for page "${match.pageId}" because its route cannot be inferred from the direct region endpoint.`,
    );
  }
  if (pageUrl && !pageUrlMatchesPage(runtime, match.pageId, page, pageUrl)) {
    throw new PprRegionRequestError(
      `[evjs] PPR region request url does not match page "${match.pageId}".`,
    );
  }
  return pageUrl ? { ...match, pageUrl } : match;
}

function inferStaticPprRegionPageUrl(
  runtime: FrameworkRuntime,
  match: PprRegionMatch,
  page: FrameworkPageRuntime | undefined,
  requestUrl: URL,
): string | undefined {
  const paths = getPprRegionPagePaths(runtime, match.pageId, page);
  return paths.length === 1 && isStaticPagePath(paths[0])
    ? new URL(paths[0], requestUrl).toString()
    : undefined;
}

function shouldRequirePprRegionPageUrl(
  runtime: FrameworkRuntime,
  match: PprRegionMatch,
  page: FrameworkPageRuntime | undefined,
): boolean {
  const paths = getPprRegionPagePaths(runtime, match.pageId, page);
  return (
    paths.length > 0 && !(paths.length === 1 && isStaticPagePath(paths[0]))
  );
}

function getPprRegionPagePaths(
  runtime: FrameworkRuntime,
  pageId: string,
  page: FrameworkPageRuntime | undefined,
): string[] {
  const routePaths = getFrameworkRuntimeRoutes(runtime)
    .filter((route) => route.pageId === pageId)
    .map((route) => route.path);
  const paths =
    routePaths.length > 0 ? routePaths : page?.path ? [page.path] : [];
  return runtime.routing.kind === "mpa"
    ? paths.flatMap((path) => {
        const documentPath = createRouteHtmlDocumentPath(path);
        return documentPath ? [documentPath] : [];
      })
    : paths;
}

function resolvePprRegionPageUrl(url: URL): string | undefined {
  const result = resolveRscFlightRequestPageUrl(url);
  if (result.error) {
    throw new PprRegionRequestError(
      formatPprRegionRequestPageUrlError(result.error),
    );
  }
  return result.value;
}

function formatPprRegionRequestPageUrlError(
  error: RscFlightRequestPageUrlError,
): string {
  switch (error) {
    case "not-absolute-path":
      return '[evjs] PPR region request url must be an absolute path starting with "/".';
    case "invalid-path":
      return "[evjs] PPR region request url is not a valid URL path.";
    case "cross-origin-or-hash":
      return "[evjs] PPR region request url must stay on the same origin and must not include a hash.";
  }
}

function normalizeRenderCoordinator(
  render: ServerRenderHandler | ServerRenderCoordinator,
): ServerRenderCoordinator {
  if (typeof render === "function") {
    return {
      render,
    };
  }
  return render;
}

function createRendererRegistryFromRuntime(
  runtime: FrameworkRuntime,
  loadModule: FrameworkServerModuleLoader,
): ServerRendererRegistry {
  const renderers = runtime.server?.renderers ?? {};
  return Object.fromEntries(
    Object.entries(renderers).map(([name, renderer]) => {
      const asset = renderer.assets.js[0];
      return [
        name,
        {
          kind: renderer.kind,
          owner: renderer.owner,
          load() {
            if (!asset) {
              return Promise.resolve({});
            }
            return loadModule(asset, renderer);
          },
        },
      ];
    }),
  );
}

function findRenderer(
  ctx: ServerRenderContext,
  renderers: ServerRendererRegistry,
): { name: string; entry: ServerRendererRegistryEntry } | undefined {
  const candidates = Object.entries(renderers).map(([name, entry]) => ({
    name,
    entry,
  }));
  const pageId = ctx.pageId;
  const routeId = ctx.route?.id;
  const preferredKind = isPartialPrerenderPageOutput(ctx.page)
    ? "ppr-shell"
    : ctx.page?.componentModel === "rsc"
      ? "page-server"
      : undefined;

  if (pageId && ctx.regionId) {
    const regionRenderer = candidates.find(
      ({ entry }) =>
        entry.kind === "ppr-region" &&
        entry.owner?.pageId === pageId &&
        entry.owner?.regionId === ctx.regionId,
    );
    if (regionRenderer) return regionRenderer;
  }

  if (pageId && preferredKind) {
    const pageRenderer = candidates.find(
      ({ entry }) =>
        entry.kind === preferredKind && entry.owner?.pageId === pageId,
    );
    if (pageRenderer) return pageRenderer;
  }

  if (pageId) {
    const pageRenderer = candidates.find(
      ({ entry }) =>
        entry.kind === "page-server" && entry.owner?.pageId === pageId,
    );
    if (pageRenderer) return pageRenderer;
  }

  if (routeId) {
    const routeRenderer = candidates.find(
      ({ entry }) =>
        (entry.kind === "page-server" || entry.kind === "rsc-page") &&
        entry.owner?.routeId === routeId,
    );
    if (routeRenderer) return routeRenderer;
  }

  return undefined;
}

function isPartialPrerenderPageOutput(
  page: ServerRenderContext["page"],
): boolean {
  return Boolean(page?.ppr || page?.rendering.prerender === "partial");
}

function loadRendererModule(
  name: string,
  entry: ServerRendererRegistryEntry,
  cache: Map<string, Promise<ServerRendererModule>>,
): Promise<ServerRendererModule> {
  const cached = cache.get(name);
  if (cached) return cached;

  const loaded = entry.load();
  cache.set(name, loaded);
  loaded.catch(() => {
    if (cache.get(name) === loaded) {
      cache.delete(name);
    }
  });
  return loaded;
}

function getNamedModuleRenderFunction(
  module: ServerRendererModule,
):
  | ((
      ctx: ServerRenderContext,
    ) => ServerRenderResult | Promise<ServerRenderResult>)
  | undefined {
  if (typeof module.render === "function") {
    return module.render as (
      ctx: ServerRenderContext,
    ) => ServerRenderResult | Promise<ServerRenderResult>;
  }

  return undefined;
}

function getDefaultModuleRenderFunction(
  module: ServerRendererModule,
):
  | ((
      ctx: ServerRenderContext,
    ) => ServerRenderResult | Promise<ServerRenderResult>)
  | undefined {
  if (typeof module.default === "function") {
    return module.default as (
      ctx: ServerRenderContext,
    ) => ServerRenderResult | Promise<ServerRenderResult>;
  }

  return undefined;
}

function invalidServerRenderResult(source: string): Response {
  return textResponse(
    `[evjs] ${source} returned an invalid result. Expected Response, string, or { html, status?, headers? }.`,
    501,
  );
}

function isServerRenderResult(result: unknown): result is ServerRenderResult {
  if (result instanceof Response) return true;
  if (typeof result === "string") return true;
  return isHtmlResult(result);
}

function isHtmlResult(
  result: unknown,
): result is { html: string; status?: unknown; headers?: unknown } {
  return Boolean(
    result &&
      typeof result === "object" &&
      typeof (result as { html?: unknown }).html === "string",
  );
}

function validateHtmlResult(
  result: { status?: unknown; headers?: unknown },
  source: string,
): Response | undefined {
  if (result.status !== undefined && !isHttpBodyStatus(result.status)) {
    return textResponse(
      `[evjs] ${source} status must be an integer HTTP status between 200 and 599 that can include an HTML body.`,
      501,
    );
  }

  if (result.headers !== undefined && !isHeadersInit(result.headers)) {
    return textResponse(
      `[evjs] ${source} headers must be valid HeadersInit.`,
      501,
    );
  }

  return undefined;
}

function toServerRenderMatch(
  value: unknown,
  source: string,
): ServerRenderContext | undefined | Response {
  if (!value) return undefined;
  if (isServerRenderContext(value)) return value;
  return textResponse(
    `[evjs] ${source} match() must return a render context or undefined.`,
    501,
  );
}

function isServerRenderContext(value: unknown): value is ServerRenderContext {
  return (
    isRecord(value) &&
    value.request instanceof Request &&
    isRecord(value.runtime)
  );
}

function matchPprRegion(
  runtime: FrameworkRuntime,
  pathname: string,
): PprRegionMatch | undefined {
  const endpoint = toRuntimePathname(
    runtime.runtime.server?.ppr ??
      joinPath(runtime.runtime.server?.basepath ?? "/__evjs", "ppr"),
  );
  if (!pageRoutePathMatches(`${endpoint}/$pageId/$regionId`, pathname)) {
    return undefined;
  }

  const endpointSegmentCount = splitMatchedRequestPath(endpoint).length;
  const segments =
    splitMatchedRequestPath(pathname).slice(endpointSegmentCount);

  const pageId = decodePprRegionPathSegment(segments[0], "page");
  const regionId = decodePprRegionPathSegment(segments[1], "region");
  if (!pageId || !regionId) return undefined;
  return { pageId, regionId };
}

/** Split a pathname after the shared matcher has validated its segment shape. */
function splitMatchedRequestPath(pathname: string): string[] {
  const withoutLeadingSlash = pathname.startsWith("/")
    ? pathname.slice(1)
    : pathname;
  const withoutTrailingSlash = withoutLeadingSlash.endsWith("/")
    ? withoutLeadingSlash.slice(0, -1)
    : withoutLeadingSlash;
  return withoutTrailingSlash ? withoutTrailingSlash.split("/") : [];
}

function decodePprRegionPathSegment(
  segment: string | undefined,
  name: "page" | "region",
): string {
  if (segment === undefined) return "";
  let value: string;
  try {
    value = decodeURIComponent(segment);
  } catch {
    throw new PprRegionRequestError(
      "[evjs] PPR region request path contains invalid URL encoding.",
    );
  }

  if (/[/?#\s]/.test(value)) {
    throw new PprRegionRequestError(
      `[evjs] PPR region request ${name} path segment must not contain separators, whitespace, query strings, or hashes.`,
    );
  }
  if (!isBuildIdentifier(value)) {
    throw new PprRegionRequestError(
      `[evjs] PPR region request ${name} path segment must contain only ${BUILD_IDENTIFIER_DESCRIPTION}.`,
    );
  }
  return value;
}

class PprRegionRequestError extends Error {}

function isPatchablePprRegionResponse(
  response: Response | undefined,
): response is Response {
  return (
    response?.ok === true &&
    isTextHtmlContentType(response.headers.get("Content-Type") ?? "")
  );
}

async function normalizePprRegionResponse(
  match: PprRegionMatch,
  response: Response,
  options: PprRegionNormalizeOptions = { readBody: true },
): Promise<Response> {
  const headers = new Headers(response.headers);
  headers.set("x-evjs-page", match.pageId);
  headers.set("x-evjs-ppr-region", match.regionId);

  const contentType = headers.get("Content-Type") ?? "";
  if (!isTextHtmlContentType(contentType)) {
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  headers.set("Content-Type", TEXT_HTML_UTF8_CONTENT_TYPE);
  removeStaleBodyHeaders(headers);
  if (!options.readBody) {
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const html = await response.text();
  return new Response(extractPprRegionFragment(html), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function removeStaleBodyHeaders(headers: Headers): void {
  for (const name of [
    "Content-Encoding",
    "Content-Length",
    "Content-MD5",
    "Digest",
    "ETag",
  ]) {
    headers.delete(name);
  }
}

function joinPath(base: string, segment: string): string {
  return `${base.replace(/\/+$/, "")}/${segment.replace(/^\/+/, "")}`;
}

function toResponse(result: unknown, source: string): Response {
  if (!isServerRenderResult(result)) {
    return invalidServerRenderResult(source);
  }

  if (result instanceof Response) return result;
  if (typeof result === "string") {
    return new Response(result, {
      headers: { "Content-Type": TEXT_HTML_UTF8_CONTENT_TYPE },
    });
  }

  const validationError = validateHtmlResult(result, source);
  if (validationError) return validationError;

  const headers = new Headers(result.headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", TEXT_HTML_UTF8_CONTENT_TYPE);
  }

  return new Response(result.html, {
    status: result.status,
    headers,
  });
}
