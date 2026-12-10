import { normalizeRoutePathname } from "@evjs/shared";
import { tryGetContext } from "hono/context-storage";
import { formatUnknownError } from "../shared/validation.js";
import type {
  FrameworkPageRuntime,
  FrameworkServerOptions,
  PprCachePolicy,
  PprRegionCache,
  PprRegionCacheEntry,
} from "./runtime-contracts.js";

export const DEFAULT_PPR_REGION_CACHE_MAX_ENTRIES = 256;

export interface PprRegionCacheMatch {
  pageId: string;
  regionId: string;
  pageUrl?: string;
}

export interface PprRegionCacheWriteOptions {
  allowSharedCache: boolean;
  store: boolean;
}

export interface PprRegionCacheRead {
  response: Response;
  state: "fresh" | "stale";
}

const pprRegionCaches = new WeakMap<FrameworkServerOptions, PprRegionCache>();
const pprRegionRevalidations = new WeakMap<
  FrameworkServerOptions,
  Set<string>
>();

export function createDefaultPprRegionCache(
  maxEntries = DEFAULT_PPR_REGION_CACHE_MAX_ENTRIES,
): PprRegionCache {
  const entries = new Map<string, PprRegionCacheEntry>();

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (isPprRegionCacheEntryExpired(entry)) {
        entries.delete(key);
        return undefined;
      }

      entries.delete(key);
      entries.set(key, entry);
      return entry;
    },
    set(key, entry) {
      entries.delete(key);
      entries.set(key, entry);
      evictLeastRecentlyUsedEntries(entries, maxEntries);
    },
    delete(key) {
      entries.delete(key);
    },
  };
}

export function createPprRegionCacheKey(
  request: Request,
  match: PprRegionCacheMatch,
): string {
  const url = new URL(match.pageUrl ?? request.url, request.url);
  const sortedParams = new URLSearchParams(url.search);
  sortedParams.sort();
  const serializedParams = sortedParams.toString();
  const canonicalSearch = serializedParams ? `?${serializedParams}` : "";
  return JSON.stringify([
    match.pageId,
    match.regionId,
    url.origin,
    normalizeRoutePathname(url.pathname),
    canonicalSearch,
  ]);
}

export async function readPprRegionCache(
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

export async function applyPprRegionCache(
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

export function schedulePprRegionRevalidation(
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

export function applyPprPageCacheHeaders(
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

export function requestAllowsSharedPprCache(request: Request): boolean {
  return (
    !request.headers.has("Cookie") && !request.headers.has("Authorization")
  );
}

export function responseAllowsSharedPprCache(headers: Headers): boolean {
  return (
    !headers.has("Set-Cookie") &&
    !hasCacheControlDirective(headers, "private") &&
    !hasCacheControlDirective(headers, "no-store") &&
    !hasCacheControlDirective(headers, "no-cache") &&
    !hasZeroCacheFreshness(headers) &&
    !hasHeaderToken(headers, "Pragma", "no-cache") &&
    !hasRestrictiveVaryHeader(headers)
  );
}

export function applyPrivatePprCacheHeaders(headers: Headers): void {
  if (
    hasCacheControlDirective(headers, "private") ||
    hasCacheControlDirective(headers, "no-store")
  ) {
    return;
  }
  headers.set("Cache-Control", "private, no-store");
}

function isPprRegionCacheEntryExpired(entry: PprRegionCacheEntry): boolean {
  return (entry.staleUntil ?? entry.expiresAt) <= Date.now();
}

function evictLeastRecentlyUsedEntries(
  entries: Map<string, PprRegionCacheEntry>,
  maxEntries: number,
): void {
  while (entries.size > maxEntries) {
    const oldest = entries.keys().next();
    if (oldest.done) return;
    entries.delete(oldest.value);
  }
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

function hasRestrictiveVaryHeader(headers: Headers): boolean {
  const vary = headers.get("Vary");
  if (!vary) return false;

  const tokens = vary
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return false;
  return tokens.some((token) => token !== "accept-encoding");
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
