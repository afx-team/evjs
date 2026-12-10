/**
 * Shared validation primitives for control-plane manifests and runtime configs.
 */

import {
  BUILD_IDENTIFIER_DESCRIPTION,
  isBuildIdentifier,
} from "../build/identifier.js";
import {
  getPageRouteParamSegmentValidationError,
  normalizeRoutePathname,
  type PageRouteParamSegmentValidationError,
  pageRoutePathShapeFromPath,
} from "../routing/page-route.js";
import {
  getPathPatternValidationError,
  type PathPatternValidationError,
} from "../routing/path-pattern.js";
import {
  formatConcreteRuntimePathSegmentValidationError,
  getConcreteRuntimePathSegmentValidationError,
} from "../runtime/path.js";
import {
  getUrlStringValidationError,
  type UrlStringValidationError,
} from "../urls/validation.js";

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function assertManifestObject(
  value: unknown,
  source: string,
): asserts value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new Error(`[evjs] ${source} must be an object.`);
  }
}

export function assertManifestTrimmedString(
  value: unknown,
  source: string,
): asserts value is string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`[evjs] ${source} must be a non-empty string.`);
  }
  if (value.trim() !== value) {
    throw new Error(
      `[evjs] ${source} must not contain leading or trailing whitespace.`,
    );
  }
}

export function assertManifestBuildIdentifier(
  value: unknown,
  source: string,
): asserts value is string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`[evjs] ${source} must be a non-empty string.`);
  }
  if (!isBuildIdentifier(value)) {
    throw new Error(
      `[evjs] ${source} must contain only ${BUILD_IDENTIFIER_DESCRIPTION}.`,
    );
  }
}

export function assertManifestBuildIdentifierKey(
  key: string,
  source: string,
  options?: { emptyKeyError?: boolean },
): void {
  if (options?.emptyKeyError && !key.trim()) {
    throw new Error(`[evjs] ${source} must not contain empty keys.`);
  }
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

export function assertManifestStringArray(
  value: unknown,
  source: string,
): void {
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

export function assertManifestAssetGroup(value: unknown, source: string): void {
  assertManifestObject(value, source);
  assertManifestStringArray(value.js, `${source}.js`);
  assertManifestStringArray(value.css, `${source}.css`);
}

export function assertManifestRenderMode(value: unknown, source: string): void {
  if (value === "csr" || value === "ssr" || value === "ssg") return;
  throw new Error(`[evjs] ${source} must be "csr", "ssr", or "ssg".`);
}

export function assertManifestHydrationMode(
  value: unknown,
  source: string,
): void {
  if (value === "none" || value === "load") return;
  throw new Error(`[evjs] ${source} must be "none" or "load".`);
}

export function assertManifestPageRenderingComponent(
  value: unknown,
  source: string,
): void {
  if (value === "client" || value === "server" || value === "rsc") return;
  throw new Error(`[evjs] ${source} must be "client", "server", or "rsc".`);
}

export function assertManifestPageRenderingHtml(
  value: unknown,
  source: string,
): void {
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

export function assertManifestPrerenderMode(
  value: unknown,
  source: string,
): void {
  if (value === "full" || value === "partial") return;
  throw new Error(`[evjs] ${source} must be "full" or "partial".`);
}

export function assertManifestPageRendering(
  value: unknown,
  source: string,
): void {
  assertManifestObject(value, source);
  assertManifestPageRenderingComponent(value.component, `${source}.component`);
  assertManifestPageRenderingHtml(value.html, `${source}.html`);
  if (value.prerender !== undefined) {
    assertManifestPrerenderMode(value.prerender, `${source}.prerender`);
  }
  if (typeof value.streaming !== "boolean") {
    throw new Error(`[evjs] ${source}.streaming must be a boolean.`);
  }
  assertManifestHydrationMode(value.hydrate, `${source}.hydrate`);
}

export function assertManifestPprDeliveryMode(
  value: unknown,
  source: string,
): void {
  if (value === "merge" || value === "stream") return;
  throw new Error(`[evjs] ${source} must be "merge" or "stream".`);
}

export function assertManifestPprRegionCache(
  value: unknown,
  source: string,
): void {
  if (value === "no-store") return;
  if (!isPlainRecord(value)) {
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

export function assertManifestRuntimeModuleType(
  value: unknown,
  source: string,
): void {
  if (
    value === "entry" ||
    value === "lifecycle" ||
    value === "react-component"
  ) {
    return;
  }
  throw new Error(
    `[evjs] ${source} must be "entry", "lifecycle", or "react-component".`,
  );
}

export function assertManifestUniqueRouteId(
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

export function assertManifestUniquePageRoutePath(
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

export function assertManifestUniquePageRouteShape(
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

export function assertManifestPageRouteParamSegments(
  path: string,
  source: string,
): void {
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

export function assertManifestPathname(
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
    throw new Error(`[evjs] ${source} ${formatManifestPathnameError(error)}`);
  }
}

export function assertManifestEndpoint(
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
    throw new Error(`[evjs] ${source} ${formatManifestPathnameError(error)}`);
  }
  const segmentError = getConcreteRuntimePathSegmentValidationError(value);
  if (segmentError) {
    throw new Error(
      `[evjs] ${source} ${formatConcreteRuntimePathSegmentValidationError(segmentError)}`,
    );
  }
}

export function assertManifestConcreteRuntimePathSegments(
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

export function assertManifestTransportBaseUrl(
  value: unknown,
  source: string,
): void {
  if (value === undefined) return;
  const error = getUrlStringValidationError(value, {
    baseUrl: "http://evjs.local/",
  });
  if (error) {
    throw new Error(
      `[evjs] ${source} ${formatManifestTransportBaseUrlError(error)}`,
    );
  }
}

function formatManifestTransportBaseUrlError(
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

function formatManifestPathnameError(
  error: PathPatternValidationError,
): string {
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
