import {
  BUILD_IDENTIFIER_DESCRIPTION,
  findBestPageRoute,
  formatContentTypeHeaderValue,
  isBuildIdentifier,
  isHeadersInit,
  isHttpBodyStatus,
  isRscFlightContentType,
  isTextHtmlContentType,
  normalizeRoutePathname,
  pageRoutePathMatches,
  RSC_FLIGHT_CONTENT_TYPE,
  type RscFlightRequestPageUrlError,
  resolveRscFlightRequestPageUrl,
  TEXT_HTML_UTF8_CONTENT_TYPE,
} from "@evjs/shared";
import { tryGetContext } from "hono/context-storage";
import { textResponse } from "../shared/responses.js";
import { formatUnknownError, isRecord } from "../shared/validation.js";
import {
  createFrameworkErrorResponse,
  reportFrameworkError,
} from "./errors.js";
import {
  createDefaultPprRegionCache,
  DEFAULT_PPR_REGION_CACHE_MAX_ENTRIES,
} from "./ppr-region-cache.js";
import type {
  FrameworkPageRuntime,
  FrameworkRenderCoordinatorOptions,
  FrameworkRouteRuntime,
  FrameworkRuntime,
  FrameworkServerModuleLoader,
  FrameworkServerOptions,
  ModuleRenderCoordinatorOptions,
  PprCachePolicy,
  PprRegionCache,
  PprRegionCacheEntry,
  RscCoordinator,
  RscFlightContext,
  RscFlightHandler,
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

const pprRegionCaches = new WeakMap<FrameworkServerOptions, PprRegionCache>();
const pprRegionRevalidations = new WeakMap<
  FrameworkServerOptions,
  Set<string>
>();

interface PprRegionCacheWriteOptions {
  allowSharedCache: boolean;
  store: boolean;
}

interface PprRegionCacheRead {
  response: Response;
  state: "fresh" | "stale";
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

  for (const regionId of Object.keys(page.ppr.regions)) {
    const regionResponse = await renderPprRegionResponse(
      options,
      request,
      { pageId, regionId, pageUrl: request.url },
      coordinator,
    );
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
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(head));

      for (const regionId of Object.keys(page.ppr?.regions ?? {})) {
        try {
          const regionResponse = await renderPprRegionResponse(
            options,
            request,
            { pageId, regionId, pageUrl: request.url },
            coordinator,
          );
          if (!isPatchablePprRegionResponse(regionResponse)) continue;

          const fragment = await regionResponse.text();
          controller.enqueue(
            encoder.encode(createPprStreamPatch(regionId, fragment)),
          );
        } catch (error) {
          controller.enqueue(
            encoder.encode(
              `<!-- ${escapeHtmlCommentText(
                reportFrameworkError(`PPR region "${regionId}" failed`, error),
              )} -->`,
            ),
          );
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

export async function handleRscFlightRequest(
  options: FrameworkServerOptions,
  request: Request,
): Promise<Response | undefined> {
  if (!options.rsc) return undefined;

  const rscEndpoint = options.runtime.runtime.server.rsc;
  if (!rscEndpoint) return undefined;
  const rscPath = toRuntimePathname(rscEndpoint);

  const url = new URL(request.url);
  if (!pageRoutePathMatches(rscPath, url.pathname)) {
    return undefined;
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return textResponse("Method Not Allowed", 405, {
      Allow: "GET, HEAD",
    });
  }

  let ctx: RscFlightContext;
  try {
    ctx = {
      request,
      runtime: options.runtime,
      ...createRscFlightPageContext(options.runtime, url),
    };
  } catch (error) {
    if (error instanceof RscFlightRequestError) {
      const response = textResponse(error.message, 400);
      return request.method === "HEAD"
        ? withoutResponseBody(response)
        : response;
    }
    throw error;
  }

  const validationError = validateRscFlightContext(ctx);
  if (validationError) {
    return request.method === "HEAD"
      ? withoutResponseBody(validationError)
      : validationError;
  }

  const coordinator = normalizeRscCoordinator(options.rsc);
  if (coordinator.match) {
    let match: boolean;
    try {
      match = toRscCoordinatorMatch(
        await coordinator.match(ctx),
        "RSC Flight coordinator",
      );
    } catch (error) {
      const response = createFrameworkErrorResponse(
        "RSC Flight match failed",
        error,
      );
      return request.method === "HEAD"
        ? withoutResponseBody(response)
        : response;
    }
    if (!match) {
      const response = textResponse(
        `[evjs] No RSC Flight coordinator matched page "${ctx.pageId}".`,
        404,
      );
      return request.method === "HEAD"
        ? withoutResponseBody(response)
        : response;
    }
  }

  try {
    const response = await coordinator.renderFlight(ctx);
    assertRscFlightResponse(response, "RSC Flight coordinator renderFlight()");
    const cacheSafeResponse = withDefaultRscFlightCacheHeaders(response);
    return request.method === "HEAD"
      ? withoutResponseBody(cacheSafeResponse)
      : cacheSafeResponse;
  } catch (error) {
    const response = createFrameworkErrorResponse(
      "RSC Flight render failed",
      error,
    );
    return request.method === "HEAD" ? withoutResponseBody(response) : response;
  }
}

function createRscFlightPageContext(
  runtime: FrameworkRuntime,
  url: URL,
): Pick<
  RscFlightContext,
  "pageUrl" | "pageId" | "page" | "rscPage" | "renderer"
> {
  const pageId = url.searchParams.get("page") ?? undefined;
  const page = pageId ? getFrameworkRuntimePages(runtime)[pageId] : undefined;
  const rscPage = pageId ? runtime.rsc?.pages?.[pageId] : undefined;
  const renderer = rscPage?.renderer
    ? runtime.server?.renderers?.[rscPage.renderer]
    : undefined;
  const pageUrl = resolveRscFlightPageUrl(url);

  return {
    pageUrl,
    pageId,
    page,
    rscPage,
    renderer,
  };
}

function resolveRscFlightPageUrl(url: URL): string | undefined {
  const result = resolveRscFlightRequestPageUrl(url);
  if (result.error) {
    throw new RscFlightRequestError(
      formatRscFlightRequestPageUrlError(result.error),
    );
  }
  return result.value;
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

function isStaticPagePath(pathname: string): boolean {
  return !/(^|\/)(?:[$:]|[*])/.test(pathname);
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

class RscFlightRequestError extends Error {}

function formatRscFlightRequestPageUrlError(
  error: RscFlightRequestPageUrlError,
): string {
  switch (error) {
    case "not-absolute-path":
      return '[evjs] RSC Flight request url must be an absolute path starting with "/".';
    case "invalid-path":
      return "[evjs] RSC Flight request url is not a valid URL path.";
    case "cross-origin-or-hash":
      return "[evjs] RSC Flight request url must stay on the same origin and must not include a hash.";
  }
}

function validateRscFlightContext(ctx: RscFlightContext): Response | undefined {
  if (!ctx.pageId) {
    return textResponse(
      "[evjs] RSC Flight request is missing the page query parameter.",
      400,
    );
  }
  if (!isBuildIdentifier(ctx.pageId)) {
    return textResponse(
      `[evjs] RSC Flight request page query parameter must contain only ${BUILD_IDENTIFIER_DESCRIPTION}.`,
      400,
    );
  }

  if (!ctx.page) {
    return textResponse(
      `[evjs] RSC page "${ctx.pageId}" is not in the runtime.`,
      404,
    );
  }

  if (ctx.pageUrl && !rscFlightPageUrlMatchesPage(ctx)) {
    return textResponse(
      `[evjs] RSC Flight request url does not match page "${ctx.pageId}".`,
      400,
    );
  }

  if (ctx.page.componentModel !== "rsc") {
    return textResponse(
      `[evjs] Page "${ctx.pageId}" is not configured with componentModel: "rsc".`,
      404,
    );
  }

  if (!ctx.rscPage) {
    return textResponse(
      `[evjs] RSC page "${ctx.pageId}" has no RSC runtime metadata.`,
      501,
    );
  }

  if (!ctx.renderer) {
    return textResponse(
      `[evjs] RSC page "${ctx.pageId}" has no loadable RSC renderer.`,
      501,
    );
  }

  return undefined;
}

function rscFlightPageUrlMatchesPage(ctx: RscFlightContext): boolean {
  if (!ctx.pageUrl || !ctx.pageId) return true;
  return pageUrlMatchesPage(ctx.runtime, ctx.pageId, ctx.page, ctx.pageUrl);
}

function pageUrlMatchesPage(
  runtime: FrameworkRuntime,
  pageId: string,
  page: FrameworkPageRuntime | undefined,
  pageUrl: string,
): boolean {
  const pathname = new URL(pageUrl).pathname;
  const pageRoutes = getFrameworkRuntimeRoutes(runtime).filter(
    (route) => route.pageId === pageId,
  );

  if (pageRoutes.length > 0) {
    if (runtime.routing.kind === "mpa") {
      return matchFrameworkPageRoute(runtime, pathname)?.pageId === pageId;
    }
    return pageRoutes.some((route) =>
      pageRoutePathMatches(route.path, pathname),
    );
  }

  return page?.path ? pageRoutePathMatches(page.path, pathname) : true;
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

function normalizeRscCoordinator(
  rsc: RscFlightHandler | RscCoordinator,
): RscCoordinator {
  if (typeof rsc === "function") {
    return {
      renderFlight: rsc,
    };
  }
  return rsc;
}

function withDefaultRscFlightCacheHeaders(response: Response): Response {
  if (response.headers.has("Cache-Control")) return response;

  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function assertRscFlightResponse(
  value: unknown,
  source: string,
): asserts value is Response {
  if (!(value instanceof Response)) {
    throw new Error(`[evjs] ${source} must return a Response.`);
  }
  if (!value.ok) return;

  const contentType = value.headers.get("Content-Type");
  if (!isRscFlightContentType(contentType)) {
    throw new Error(
      `[evjs] ${source} must return Content-Type "${RSC_FLIGHT_CONTENT_TYPE}"; received ${formatContentTypeHeaderValue(
        contentType,
      )}.`,
    );
  }
}

function toRscCoordinatorMatch(value: unknown, source: string): boolean {
  if (typeof value === "boolean") return value;
  throw new Error(`[evjs] ${source} match() must return a boolean.`);
}

function withoutResponseBody(response: Response): Response {
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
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

function matchRoute(
  routes: FrameworkRouteRuntime[],
  pathname: string,
): FrameworkRouteRuntime | undefined {
  return findBestPageRoute(routes, pathname);
}

function matchFrameworkPageRoute(
  runtime: FrameworkRuntime,
  pathname: string,
): FrameworkRouteRuntime | undefined {
  const routes = getFrameworkRuntimeRoutes(runtime);
  if (runtime.routing.kind === "spa") return matchRoute(routes, pathname);
  if (!pathname.endsWith(".html")) return undefined;

  const direct = matchRoute(routes, pathname);
  if (direct) return direct;

  return routes.find((route) => {
    const documentPath = createRouteHtmlDocumentPath(route.path);
    return documentPath ? pageRoutePathMatches(documentPath, pathname) : false;
  });
}

function createRouteHtmlDocumentPath(pathname: string): string | undefined {
  if (!isStaticPagePath(pathname)) return undefined;
  const normalizedPath = normalizeRoutePathname(pathname);
  if (normalizedPath === "/") return "/index.html";

  const segments = normalizedPath.slice(1).split("/");
  const last = segments.at(-1);
  if (!last) return undefined;
  return `/${[...segments.slice(0, -1), `${last}.html`].join("/")}`;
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

function createPprRegionCacheKey(
  request: Request,
  match: PprRegionMatch,
): string {
  const url = new URL(match.pageUrl ?? request.url, request.url);
  return JSON.stringify([
    match.pageId,
    match.regionId,
    url.origin,
    normalizeRoutePathname(url.pathname),
    url.search,
  ]);
}

async function readPprRegionCache(
  options: FrameworkServerOptions,
  key: string,
  policy: PprCachePolicy,
): Promise<PprRegionCacheRead | undefined> {
  const revalidate = getPprRegionRevalidate(policy);
  if (revalidate === undefined) return undefined;

  const cache = getPprRegionCache(options);
  const cached = await getPprRegionCacheEntry(cache, key);
  if (!cached) return undefined;
  const headers = new Headers(cached.headers);
  if (!responseAllowsSharedPprCache(headers)) {
    await deletePprRegionCacheEntry(cache, key);
    return undefined;
  }
  const now = Date.now();
  const isFresh = cached.expiresAt > now;
  const isStale =
    !isFresh && cached.staleUntil !== undefined && cached.staleUntil > now;
  if (!isFresh && !isStale) {
    await deletePprRegionCacheEntry(cache, key);
    return undefined;
  }

  headers.set("x-evjs-cache", isFresh ? "HIT" : "STALE");
  return {
    state: isFresh ? "fresh" : "stale",
    response: new Response(cached.body.slice(0), {
      status: cached.status,
      statusText: cached.statusText,
      headers,
    }),
  };
}

async function applyPprRegionCache(
  options: FrameworkServerOptions,
  key: string,
  policy: PprCachePolicy,
  response: Response,
  writeOptions: PprRegionCacheWriteOptions,
): Promise<Response> {
  const headers = new Headers(response.headers);
  const revalidate = getPprRegionRevalidate(policy);
  const canUseSharedCache = responseAllowsSharedPprCache(headers);
  if (!writeOptions.allowSharedCache || !canUseSharedCache) {
    if (writeOptions.allowSharedCache && !canUseSharedCache) {
      await deletePprRegionCacheEntry(getPprRegionCache(options), key);
    }
    applyPrivatePprCacheHeaders(headers);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  if (revalidate === undefined) {
    if (!headers.has("Cache-Control")) {
      headers.set("Cache-Control", "no-store");
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  if (!headers.has("Cache-Control")) {
    headers.set(
      "Cache-Control",
      createRevalidateCacheControl(
        revalidate,
        getPprStaleWhileRevalidate(options),
      ),
    );
  }
  headers.set("x-evjs-cache", "MISS");

  if (!writeOptions.store) {
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const body = await response.arrayBuffer();
  if (response.ok) {
    const now = Date.now();
    const staleWhileRevalidate = getPprStaleWhileRevalidate(options);
    const entry: PprRegionCacheEntry = {
      expiresAt: now + revalidate * 1000,
      ...(staleWhileRevalidate > 0
        ? { staleUntil: now + (revalidate + staleWhileRevalidate) * 1000 }
        : {}),
      status: response.status,
      statusText: response.statusText,
      headers: [...headers.entries()].filter(
        ([name]) => name.toLowerCase() !== "x-evjs-cache",
      ),
      body,
    };
    await setPprRegionCacheEntry(getPprRegionCache(options), key, entry);
  }

  return new Response(body.slice(0), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function getPprRegionRevalidate(policy: PprCachePolicy): number | undefined {
  if (policy === "no-store") return undefined;
  if (!Number.isInteger(policy.revalidate) || policy.revalidate <= 0) {
    return undefined;
  }
  return policy.revalidate;
}

function getPprStaleWhileRevalidate(options: FrameworkServerOptions): number {
  const value = options.ppr?.staleWhileRevalidate;
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : 0;
}

function createRevalidateCacheControl(
  revalidate: number,
  staleWhileRevalidate = 0,
): string {
  return staleWhileRevalidate > 0
    ? `s-maxage=${revalidate}, stale-while-revalidate=${staleWhileRevalidate}`
    : `s-maxage=${revalidate}`;
}

function getPprRegionCache(options: FrameworkServerOptions): PprRegionCache {
  if (options.ppr?.regionCache) return options.ppr.regionCache;

  let cache = pprRegionCaches.get(options);
  if (!cache) {
    cache = createDefaultPprRegionCache(
      options.ppr?.maxRegionCacheEntries ??
        DEFAULT_PPR_REGION_CACHE_MAX_ENTRIES,
    );
    pprRegionCaches.set(options, cache);
  }
  return cache;
}

async function getPprRegionCacheEntry(
  cache: PprRegionCache,
  key: string,
): Promise<PprRegionCacheEntry | undefined> {
  try {
    return await cache.get(key);
  } catch (error) {
    console.error(
      `[evjs] PPR region cache get failed for "${key}": ${formatUnknownError(error)}`,
    );
    return undefined;
  }
}

async function setPprRegionCacheEntry(
  cache: PprRegionCache,
  key: string,
  entry: PprRegionCacheEntry,
): Promise<void> {
  try {
    await cache.set(key, entry);
  } catch (error) {
    console.error(
      `[evjs] PPR region cache set failed for "${key}": ${formatUnknownError(error)}`,
    );
  }
}

async function deletePprRegionCacheEntry(
  cache: PprRegionCache,
  key: string,
): Promise<void> {
  try {
    await cache.delete?.(key);
  } catch (error) {
    console.error(
      `[evjs] PPR region cache delete failed for "${key}": ${formatUnknownError(error)}`,
    );
  }
}

function schedulePprRegionRevalidation(
  options: FrameworkServerOptions,
  key: string,
  task: () => Promise<unknown>,
): void {
  let active = pprRegionRevalidations.get(options);
  if (!active) {
    active = new Set();
    pprRegionRevalidations.set(options, active);
  }
  if (active.has(key)) return;
  active.add(key);

  const promise = Promise.resolve()
    .then(task)
    .catch((error) => {
      console.error(
        `[evjs] PPR region stale revalidation failed for "${key}": ${formatUnknownError(error)}`,
      );
    })
    .finally(() => {
      active.delete(key);
    });

  waitUntilPprRegionRevalidation(promise);
}

function waitUntilPprRegionRevalidation(promise: Promise<unknown>): void {
  try {
    const context = tryGetContext();
    const executionCtx = context?.executionCtx as
      | { waitUntil?: (p: Promise<unknown>) => void }
      | undefined;
    executionCtx?.waitUntil?.(promise);
  } catch {
    // Hono only exposes executionCtx in runtimes that provide waitUntil.
  }
}

function applyPprPageCacheHeaders(
  headers: Headers,
  page: FrameworkPageRuntime,
  options: FrameworkServerOptions,
  allowSharedCache: boolean,
): void {
  if (!allowSharedCache || !responseAllowsSharedPprCache(headers)) {
    applyPrivatePprCacheHeaders(headers);
    return;
  }
  if (headers.has("Cache-Control")) return;

  const cacheControl = getPprPageCacheControl(page, options);
  if (cacheControl) {
    headers.set("Cache-Control", cacheControl);
  }
}

function requestAllowsSharedPprCache(request: Request): boolean {
  return (
    !request.headers.has("Cookie") && !request.headers.has("Authorization")
  );
}

function responseAllowsSharedPprCache(headers: Headers): boolean {
  return (
    !headers.has("Set-Cookie") &&
    !hasCacheControlDirective(headers, "private") &&
    !hasCacheControlDirective(headers, "no-store") &&
    !hasCacheControlDirective(headers, "no-cache") &&
    !hasZeroCacheFreshness(headers) &&
    !hasHeaderToken(headers, "Pragma", "no-cache") &&
    !headers.has("Vary")
  );
}

function hasCacheControlDirective(
  headers: Headers,
  name: "no-cache" | "no-store" | "private",
): boolean {
  const value = headers.get("Cache-Control");
  if (!value) return false;

  return value.split(",").some((directive) => {
    const separator = directive.indexOf("=");
    const directiveName = (
      separator === -1 ? directive : directive.slice(0, separator)
    )
      .trim()
      .toLowerCase();
    return directiveName === name;
  });
}

function hasZeroCacheFreshness(headers: Headers): boolean {
  const value = headers.get("Cache-Control");
  if (!value) return false;

  return value.split(",").some((directive) => {
    const separator = directive.indexOf("=");
    if (separator === -1) return false;
    const name = directive.slice(0, separator).trim().toLowerCase();
    if (name !== "max-age" && name !== "s-maxage") return false;
    const seconds = directive
      .slice(separator + 1)
      .trim()
      .replace(/^"|"$/g, "");
    return /^\d+$/.test(seconds) && Number(seconds) === 0;
  });
}

function hasHeaderToken(
  headers: Headers,
  header: "Pragma",
  token: string,
): boolean {
  return (
    headers
      .get(header)
      ?.split(",")
      .some((value) => value.trim().toLowerCase() === token) ?? false
  );
}

function applyPrivatePprCacheHeaders(headers: Headers): void {
  if (
    hasCacheControlDirective(headers, "private") ||
    hasCacheControlDirective(headers, "no-store")
  ) {
    return;
  }
  headers.set("Cache-Control", "private, no-store");
}

function getPprPageCacheControl(
  page: FrameworkPageRuntime,
  options: FrameworkServerOptions,
): string | undefined {
  if (!page.ppr) return undefined;

  const regions = Object.values(page.ppr.regions);
  if (regions.length === 0) return "no-store";

  let minRevalidate = Number.POSITIVE_INFINITY;
  for (const region of regions) {
    const revalidate = getPprRegionRevalidate(region.cache ?? "no-store");
    if (revalidate === undefined) return "no-store";
    minRevalidate = Math.min(minRevalidate, revalidate);
  }

  return createRevalidateCacheControl(
    minRevalidate,
    getPprStaleWhileRevalidate(options),
  );
}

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

function extractPprRegionFragment(html: string): string {
  if (!/<!doctype|<html[\s>]/i.test(html)) return html;

  const mountMatch = html.match(
    /<div\s+[^>]*(?:id=["']app["']|data-evjs-mount=["'][^"']+["'])[^>]*>/i,
  );
  if (mountMatch?.[0] && mountMatch.index !== undefined) {
    const fragment = extractBalancedDivContent(
      html,
      mountMatch.index,
      mountMatch[0].length,
    );
    if (fragment) return fragment;
  }

  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch?.[1]) {
    return bodyMatch[1].replace(/<script\b[\s\S]*?<\/script>/gi, "").trim();
  }

  return html;
}

function replacePprRegionPlaceholder(
  html: string,
  regionId: string,
  fragment: string,
): string {
  const range = findPprRegionPlaceholderRange(html, regionId);
  if (!range) return replaceFirstSuspenseFallback(html, fragment);
  return `${html.slice(0, range.start)}${fragment}${html.slice(range.end)}`;
}

function splitHtmlForPprStream(html: string): { head: string; tail: string } {
  const closeBody = html.match(/<\/body\s*>/i);
  if (!closeBody || closeBody.index === undefined) {
    return { head: html, tail: "" };
  }

  return {
    head: html.slice(0, closeBody.index),
    tail: html.slice(closeBody.index),
  };
}

function createPprStreamPatch(regionId: string, fragment: string): string {
  return [
    `<script data-evjs-ppr-stream-region="${escapeHtmlAttribute(regionId)}">`,
    "(function(){",
    `var regionId=${jsonForInlineScript(regionId)};`,
    `var html=${jsonForInlineScript(fragment)};`,
    "var currentScript=document.currentScript;",
    "var template=document.createElement('template');",
    "template.innerHTML=html;",
    "var root=document.body||document.documentElement;",
    "var explicit=document.querySelectorAll('[data-evjs-ppr-region]');",
    "for(var i=0;i<explicit.length;i++){",
    "var target=explicit[i];",
    "if(target.getAttribute('data-evjs-ppr-region')===regionId){",
    "target.replaceWith(template.content.cloneNode(true));",
    "if(currentScript)currentScript.remove();return;",
    "}",
    "}",
    "var walker=document.createTreeWalker(root,128);",
    "var start=null,node;",
    "while((node=walker.nextNode())){",
    "var value=node.nodeValue||'';",
    "if(!start&&(value==='$!'||value==='$?')){start=node;continue;}",
    "if(start&&value==='/$'){",
    "var range=document.createRange();",
    "range.setStartBefore(start);range.setEndAfter(node);",
    "range.deleteContents();",
    "range.insertNode(template.content.cloneNode(true));",
    "if(currentScript)currentScript.remove();return;",
    "}",
    "}",
    "})();",
    "</script>",
  ].join("");
}

function jsonForInlineScript(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlCommentText(value: string): string {
  return value.replace(/--/g, "- -").replace(/>/g, "&gt;");
}

function findPprRegionPlaceholderRange(
  html: string,
  regionId: string,
): { start: number; end: number } | undefined {
  const openPattern = new RegExp(
    `<([A-Za-z][\\w:-]*)\\b[^>]*\\sdata-evjs-ppr-region=(["'])${escapeRegExp(regionId)}\\2[^>]*>`,
    "i",
  );
  const match = openPattern.exec(html);
  if (!match?.[0] || match.index === undefined) return undefined;

  const tagName = match[1];
  const start = match.index;
  const openTag = match[0];
  if (openTag.endsWith("/>")) {
    return {
      start,
      end: start + openTag.length,
    };
  }

  const end = findBalancedElementEnd(html, tagName, start, openTag.length);
  return end === undefined ? undefined : { start, end };
}

function replaceFirstSuspenseFallback(html: string, fragment: string): string {
  const range = findFirstSuspenseFallbackRange(html);
  if (!range) return html;
  return `${html.slice(0, range.start)}${fragment}${html.slice(range.end)}`;
}

function findFirstSuspenseFallbackRange(
  html: string,
): { start: number; end: number } | undefined {
  const startPattern = /<!--\$(?:[!?])?-->/g;
  let startMatch = startPattern.exec(html);

  while (startMatch) {
    const end = html.indexOf("<!--/$-->", startPattern.lastIndex);
    if (end === -1) return undefined;
    const marker = startMatch[0];
    if (marker !== "<!--$-->") {
      return {
        start: startMatch.index,
        end: end + "<!--/$-->".length,
      };
    }
    startMatch = startPattern.exec(html);
  }

  return undefined;
}

function findBalancedElementEnd(
  html: string,
  tagName: string,
  openIndex: number,
  openLength: number,
): number | undefined {
  const tagPattern = new RegExp(`</?${escapeRegExp(tagName)}\\b[^>]*>`, "gi");
  tagPattern.lastIndex = openIndex + openLength;
  let depth = 1;

  for (
    let match = tagPattern.exec(html);
    match;
    match = tagPattern.exec(html)
  ) {
    const tag = match[0];
    if (tag.startsWith("</")) {
      depth -= 1;
      if (depth === 0) return match.index + tag.length;
      continue;
    }

    if (!tag.endsWith("/>")) {
      depth += 1;
    }
  }

  return undefined;
}

function extractBalancedDivContent(
  html: string,
  openIndex: number,
  openLength: number,
): string | undefined {
  const tagPattern = /<\/?div\b[^>]*>/gi;
  tagPattern.lastIndex = openIndex + openLength;
  let depth = 1;

  for (
    let match = tagPattern.exec(html);
    match;
    match = tagPattern.exec(html)
  ) {
    const tag = match[0];
    if (tag.startsWith("</")) {
      depth -= 1;
      if (depth === 0) {
        return html.slice(openIndex + openLength, match.index).trim();
      }
      continue;
    }

    if (!tag.endsWith("/>")) {
      depth += 1;
    }
  }

  return undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function joinPath(base: string, segment: string): string {
  return `${base.replace(/\/+$/, "")}/${segment.replace(/^\/+/, "")}`;
}

function toRuntimePathname(endpoint: string): string {
  return endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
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
