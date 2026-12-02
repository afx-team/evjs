/**
 * HTTP method utilities shared across the ev runtime.
 */

/** Supported HTTP methods for route handlers. */
export const HTTP_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
] as const;

export const HTTP_METHOD_LIST_DESCRIPTION = HTTP_METHODS.join(", ");
export const APPLICATION_JSON_CONTENT_TYPE = "application/json";
export const TEXT_HTML_CONTENT_TYPE = "text/html";
export const TEXT_PLAIN_CONTENT_TYPE = "text/plain";
export const RSC_FLIGHT_CONTENT_TYPE = "text/x-component";
export const TEXT_HTML_UTF8_CONTENT_TYPE = `${TEXT_HTML_CONTENT_TYPE}; charset=utf-8`;
export const TEXT_PLAIN_UTF8_CONTENT_TYPE = `${TEXT_PLAIN_CONTENT_TYPE}; charset=utf-8`;

/** Union type of supported HTTP methods. */
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** Type guard: returns true if value is an integer HTTP error status. */
export function isHttpErrorStatus(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 400 &&
    value <= 599
  );
}

/** Type guard: returns true if value is an HTTP status that can include a body. */
export function isHttpBodyStatus(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 200 &&
    value <= 599 &&
    value !== 204 &&
    value !== 205 &&
    value !== 304
  );
}

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function isValidHeaderName(value: unknown): value is string {
  return typeof value === "string" && HEADER_NAME_PATTERN.test(value);
}

function isValidHeaderValue(value: unknown): value is string {
  return typeof value === "string" && !/[\r\n]/.test(value);
}

function readHeadersInitEntriesFallback(
  value: unknown,
): Array<[string, string]> | undefined {
  if (value === undefined) return [];
  if (value === null || typeof value !== "object") return undefined;

  const entries: Array<[string, string]> = [];
  if (Array.isArray(value)) {
    for (const pair of value) {
      if (
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        !isValidHeaderName(pair[0]) ||
        !isValidHeaderValue(pair[1])
      ) {
        return undefined;
      }
      entries.push([pair[0].toLowerCase(), pair[1]]);
    }
    return entries;
  }

  if (typeof (value as { forEach?: unknown }).forEach === "function") {
    let valid = true;
    (
      value as { forEach: (cb: (val: unknown, key: unknown) => void) => void }
    ).forEach((headerValue, headerName) => {
      if (!isValidHeaderName(headerName) || !isValidHeaderValue(headerValue)) {
        valid = false;
        return;
      }
      entries.push([headerName.toLowerCase(), headerValue]);
    });
    return valid ? entries : undefined;
  }

  for (const [headerName, headerValue] of Object.entries(value)) {
    if (!isValidHeaderName(headerName) || !isValidHeaderValue(headerValue)) {
      return undefined;
    }
    entries.push([headerName.toLowerCase(), headerValue]);
  }
  return entries;
}

interface HeadersInstanceLike {
  entries(): IterableIterator<[string, string]>;
  forEach(callback: (value: string, name: string) => void): void;
  set(name: string, value: string): void;
}

type HeadersInitLike =
  | HeadersInstanceLike
  | { forEach(callback: (value: string, name: string) => void): void }
  | Iterable<readonly [string, string]>
  | readonly (readonly [string, string])[]
  | Record<string, string>;

type HeadersCtorLike = new (init?: unknown) => HeadersInstanceLike;

function getHeadersConstructor(): HeadersCtorLike | undefined {
  return (globalThis as { Headers?: HeadersCtorLike }).Headers;
}

/**
 * Normalize HeadersInit entries into lowercase `[name, value]` pairs without
 * requiring a global `Headers` constructor (safe on legacy H5 WebViews).
 */
export function normalizeHeaderEntries(
  value: HeadersInitLike | undefined,
): Array<[string, string]> {
  if (value === undefined) return [];
  const HeadersConstructor = getHeadersConstructor();
  if (HeadersConstructor) {
    return [...new HeadersConstructor(value).entries()];
  }
  const entries = readHeadersInitEntriesFallback(value);
  if (!entries) {
    throw new TypeError("[evjs] Invalid HeadersInit value.");
  }
  const merged = new Map<string, string>();
  for (const [name, headerValue] of entries) {
    const existing = merged.get(name);
    merged.set(
      name,
      existing === undefined ? headerValue : `${existing}, ${headerValue}`,
    );
  }
  return [...merged.entries()];
}

/**
 * Merge one or more HeadersInit inputs into a `Headers` instance when supported,
 * or a lowercase plain record fallback on legacy H5 engines without `Headers`.
 */
export function mergeHeadersInit(
  ...values: Array<HeadersInitLike | undefined>
): HeadersInstanceLike | Record<string, string> {
  const HeadersConstructor = getHeadersConstructor();
  if (HeadersConstructor) {
    const headers = new HeadersConstructor();
    for (const value of values) {
      if (!value) continue;
      new HeadersConstructor(value).forEach((headerValue, headerName) => {
        headers.set(headerName, headerValue);
      });
    }
    return headers;
  }
  const record: Record<string, string> = {};
  for (const value of values) {
    if (!value) continue;
    for (const [headerName, headerValue] of normalizeHeaderEntries(value)) {
      record[headerName] = headerValue;
    }
  }
  return record;
}

/** Type guard: returns true if value can be passed to the Headers constructor. */
export function isHeadersInit(value: unknown): boolean {
  if (value === null) return false;
  const HeadersConstructor = getHeadersConstructor();
  if (HeadersConstructor) {
    try {
      new HeadersConstructor(value);
      return true;
    } catch {
      return false;
    }
  }
  return readHeadersInitEntriesFallback(value) !== undefined;
}

/** Type guard: returns true if value is the application/json media type. */
export function isApplicationJsonContentType(value: unknown): value is string {
  return isContentTypeMediaType(value, APPLICATION_JSON_CONTENT_TYPE);
}

/** Format a Content-Type header value for diagnostics. */
export function formatContentTypeHeaderValue(value: string | null): string {
  return value === null ? "missing Content-Type" : `"${value}"`;
}

/** Type guard: returns true if value is the text/html media type. */
export function isTextHtmlContentType(value: unknown): value is string {
  return isContentTypeMediaType(value, TEXT_HTML_CONTENT_TYPE);
}

/** Type guard: returns true if value is the React Flight media type. */
export function isRscFlightContentType(value: unknown): value is string {
  return isContentTypeMediaType(value, RSC_FLIGHT_CONTENT_TYPE);
}

/** Type guard: returns true if value is a valid uppercase HTTP method. */
export function isHttpMethod(value: string): value is HttpMethod {
  return (HTTP_METHODS as readonly string[]).includes(value);
}

/**
 * Normalize a string to a valid HttpMethod.
 * Returns undefined if the value is not a recognized HTTP method.
 */
export function toHttpMethod(value: string): HttpMethod | undefined {
  const upper = value.toUpperCase();
  return (HTTP_METHODS as readonly string[]).includes(upper)
    ? (upper as HttpMethod)
    : undefined;
}

function isContentTypeMediaType(
  value: unknown,
  expected: string,
): value is string {
  if (typeof value !== "string") return false;
  const [mediaType] = value.split(";", 1);
  return mediaType.trim().toLowerCase() === expected;
}
