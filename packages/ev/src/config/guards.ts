/**
 * Shared config validation primitives and table-driven schema key checks.
 */

export interface ConfigKeySchema {
  readonly keys: ReadonlySet<string>;
  readonly defaultPath: string;
  readonly supported: string;
}

function keySchema(
  defaultPath: string,
  keys: readonly string[],
  supported: string,
): ConfigKeySchema {
  return { keys: new Set(keys), defaultPath, supported };
}

export const CONFIG_KEY_SCHEMAS = {
  root: keySchema(
    "config",
    [
      "resolve",
      "externals",
      "conventions",
      "target",
      "polyfill",
      "output",
      "dev",
      "logging",
      "server",
      "transport",
      "routing",
      "application",
      "bundler",
      "plugins",
    ],
    "conventions, output, dev, logging, server, transport, routing, application, bundler, or plugins",
  ),
  clientTarget: keySchema("target", ["android", "ios"], "android and ios"),
  pageRouting: keySchema(
    "routing",
    ["mode", "basepath", "html", "mount", "lazyRoutes"],
    "mode, basepath, html, mount, or lazyRoutes",
  ),
  configRouteApplication: keySchema(
    "application",
    ["pageRoot", "document", "routes", "layout"],
    "pageRoot, document, layout, or routes",
  ),
  configRoute: keySchema(
    "application.routes",
    [
      "path",
      "page",
      "component",
      "redirect",
      "wrappers",
      "layout",
      "routes",
      "exact",
    ],
    "path, page, component, redirect, wrappers, layout, routes, or exact",
  ),
  configRouteDocument: keySchema(
    "application.document",
    ["template", "mount"],
    "template or mount",
  ),
  dev: keySchema(
    "dev",
    ["port", "https", "proxy", "cliShortcuts"],
    "port, https, proxy, or cliShortcuts",
  ),
  logging: keySchema("logging", ["browserToTerminal"], "browserToTerminal"),
  server: keySchema(
    "server",
    ["basepath", "rsc", "resolve", "externals", "dev"],
    "basepath, rsc, resolve, externals, or dev",
  ),
  serverResolve: keySchema("server.resolve", ["alias"], "alias"),
  serverDev: keySchema("server.dev", ["port", "https"], "port or https"),
  serverRsc: keySchema("server.rsc", ["endpoint"], "endpoint"),
  transport: keySchema(
    "transport",
    ["baseUrl", "credentials", "headers"],
    "baseUrl, credentials, and headers",
  ),
  polyfill: keySchema("polyfill", ["coreJs"], "coreJs"),
  output: keySchema(
    "output",
    ["client", "server", "crossOriginLoading"],
    "client, server, or crossOriginLoading",
  ),
  https: keySchema("dev.https", ["key", "cert"], "key and cert"),
  devProxyRule: keySchema(
    "dev.proxy",
    ["context", "target", "pathRewrite", "changeOrigin", "secure"],
    "context, target, pathRewrite, changeOrigin, or secure",
  ),
  plugin: keySchema(
    "plugins",
    [
      "id",
      "dependencies",
      "optionalDependencies",
      "enforce",
      "configure",
      "setup",
      "cliShortcuts",
      "emitIR",
    ],
    "id, dependencies, optionalDependencies, enforce, configure, setup, cliShortcuts, or emitIR",
  ),
  bundler: keySchema(
    "bundler",
    ["name", "capabilities", "devClientListener", "build", "dev", "analyze"],
    "name, capabilities, devClientListener, build, dev, or analyze",
  ),
  bundlerCapabilities: keySchema(
    "bundler.capabilities",
    ["build", "dev"],
    "build or dev",
  ),
  bundlerBuildCapabilities: keySchema(
    "bundler.capabilities.build",
    ["server", "rsc", "ppr"],
    "server, rsc, or ppr",
  ),
  bundlerDevCapabilities: keySchema(
    "bundler.capabilities.dev",
    ["clientMiddleware", "spaPageChanges"],
    "clientMiddleware or spaPageChanges",
  ),
} as const satisfies Record<string, ConfigKeySchema>;

export type ConfigKeySchemaName = keyof typeof CONFIG_KEY_SCHEMAS;

export function assertSchemaConfigKeys(
  schemaName: ConfigKeySchemaName,
  config: object,
  pathOverride?: string,
  getCustomError?: (key: string) => string | undefined,
): void {
  const schema = CONFIG_KEY_SCHEMAS[schemaName];
  assertKnownConfigKeys(
    config,
    schema.keys,
    pathOverride ?? schema.defaultPath,
    schema.supported,
    getCustomError,
  );
}

export function assertKnownConfigKeys(
  config: object,
  allowedKeys: ReadonlySet<string>,
  path: string,
  supportedKeys: string,
  getCustomError?: (key: string) => string | undefined,
): void {
  for (const key of Object.keys(config)) {
    if (allowedKeys.has(key)) continue;
    const customError = getCustomError?.(key);
    throw new Error(
      customError ??
        `[evjs] ${path}.${key} is not supported. Use ${supportedKeys}.`,
    );
  }
}

export function assertPlainConfigRecord(
  value: unknown,
  path: string,
  description: string,
  allowedSymbol?: symbol,
): Record<string, unknown> {
  if (isPlainConfigRecord(value)) {
    assertEnumerableStringOwnKeys(value, path, allowedSymbol);
    return value;
  }
  throw new Error(`[evjs] ${path} must be ${description}.`);
}

export function assertEnumerableStringOwnKeys(
  value: object,
  path: string,
  allowedSymbol?: symbol,
): void {
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") {
      if (key === allowedSymbol) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor && !descriptor.enumerable && "value" in descriptor) {
          continue;
        }
      }
      throw new Error(`[evjs] ${path} must not contain symbol fields.`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw new Error(
        `[evjs] ${path}.${key} must be an enumerable data property so config resolution does not execute accessors or lose fields during serialization.`,
      );
    }
  }
}

export function assertConfigArray(value: unknown[], path: string): void {
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) {
      throw new Error(
        `[evjs] ${path} must not be sparse; index ${index} is missing.`,
      );
    }
  }
  for (const key of Reflect.ownKeys(value)) {
    if (key === "length") continue;
    if (typeof key !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(key)) {
      throw new Error(
        `[evjs] ${path} arrays must not contain symbol or extra properties.`,
      );
    }
    if (Number(key) >= value.length) {
      throw new Error(`[evjs] ${path} array index ${key} is out of bounds.`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw new Error(
        `[evjs] ${path}[${key}] must be an enumerable data property so config resolution does not execute accessors or lose fields during serialization.`,
      );
    }
  }
}

export function isPlainConfigRecord(
  value: unknown,
): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function assertNonEmptyString(value: unknown, path: string): string {
  if (typeof value === "string" && value.trim()) return value;
  throw new Error(`[evjs] ${path} must be a non-empty string.`);
}

export function assertTrimmedNonEmptyString(
  value: unknown,
  path: string,
): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`[evjs] ${path} must be a non-empty string.`);
  }
  if (value.trim() !== value) {
    throw new Error(
      `[evjs] ${path} must not contain leading or trailing whitespace.`,
    );
  }
  return value;
}
