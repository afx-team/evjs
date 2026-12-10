import {
  BUILD_IDENTIFIER_DESCRIPTION,
  findBestPageRoute,
  formatContentTypeHeaderValue,
  isBuildIdentifier,
  isRscFlightContentType,
  normalizeRoutePathname,
  pageRoutePathMatches,
  RSC_FLIGHT_CONTENT_TYPE,
  type RscFlightRequestPageUrlError,
  resolveRscFlightRequestPageUrl,
} from "@evjs/shared";
import { textResponse } from "../shared/responses.js";
import { createFrameworkErrorResponse } from "./errors.js";
import type {
  FrameworkPageRuntime,
  FrameworkRouteRuntime,
  FrameworkRuntime,
  FrameworkServerOptions,
  RscCoordinator,
  RscFlightContext,
  RscFlightHandler,
} from "./runtime-contracts.js";
import {
  getFrameworkRuntimePages,
  getFrameworkRuntimeRoutes,
} from "./runtime-validation.js";

class RscFlightRequestError extends Error {}

export function toRuntimePathname(endpoint: string): string {
  return endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
}

export function withoutResponseBody(response: Response): Response {
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function isStaticPagePath(pathname: string): boolean {
  return !/(^|\/)(?:[$:]|[*])/.test(pathname);
}

export function createRouteHtmlDocumentPath(
  pathname: string,
): string | undefined {
  if (!isStaticPagePath(pathname)) return undefined;
  const normalizedPath = normalizeRoutePathname(pathname);
  if (normalizedPath === "/") return "/index.html";

  const segments = normalizedPath.slice(1).split("/");
  const last = segments.at(-1);
  if (!last) return undefined;
  return `/${[...segments.slice(0, -1), `${last}.html`].join("/")}`;
}

export function matchFrameworkPageRoute(
  runtime: FrameworkRuntime,
  pathname: string,
): FrameworkRouteRuntime | undefined {
  const routes = getFrameworkRuntimeRoutes(runtime);
  if (runtime.routing.kind === "spa") {
    return findBestPageRoute(routes, pathname);
  }
  if (!pathname.endsWith(".html")) return undefined;

  const direct = findBestPageRoute(routes, pathname);
  if (direct) return direct;

  return routes.find((route) => {
    const documentPath = createRouteHtmlDocumentPath(route.path);
    return documentPath ? pageRoutePathMatches(documentPath, pathname) : false;
  });
}

export function pageUrlMatchesPage(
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
