import {
  type AbsoluteHttpUrlValidationError,
  DEFAULT_SERVER_BASE_PATH,
  formatConcreteRuntimePathSegmentValidationError,
  getAbsoluteHttpUrlValidationError,
  getConcreteRuntimePathSegmentValidationError,
  getPathPatternListValidationError,
  getPathPatternValidationError,
  type PathPatternListValidationError,
  type PathPatternValidationError,
} from "@evjs/shared";
import { assertPluginId } from "@evjs/shared/manifest";
import { CLIENT_TARGET_MINIMUM } from "../_internal/build/bundler/client-compatibility.js";
import type { BundlerAdapter } from "../_internal/build/bundler/contracts.js";
import {
  assertFrameworkOutputDirectory,
  assertSeparateFrameworkOutputDirectories,
} from "../_internal/build/conventions/output-path-conventions.js";
import { CANONICAL_PAGE_ROUTE_ROOT } from "../_internal/build/conventions/page-route-conventions.js";
import type { Plugin } from "../plugin/contracts.js";
import {
  copyDefinedPluginRuntime,
  definedPluginRuntimeMetadata,
} from "../plugin/definition.js";
import { isPluginLifecycleDescriptorField } from "../plugin/hook-names.js";
import { resolveConfigRouteProfile } from "./config-routes.js";
import {
  assertConfigArray,
  assertKnownConfigKeys,
  assertNonEmptyString,
  assertPlainConfigRecord,
  assertSchemaConfigKeys,
  assertTrimmedNonEmptyString,
  CONFIG_KEY_SCHEMAS,
} from "./guards.js";
import type {
  BrowserToTerminal,
  ClientTarget,
  Config,
  CrossOriginLoadingPolicy,
  DevConfig,
  DevProxyPathRewrite,
  DevProxyRule,
  LoggingConfig,
  OutputConfig,
  PageFileConfig,
  PageFileConfigPluginCheck,
  PageRoutingMode,
  PolyfillConfig,
  ResolvedConfig,
  ResolvedDevConfig,
  ResolvedLoggingConfig,
  ResolvedOutputConfig,
  ResolvedPageRoutingConfig,
  ResolvedPolyfillConfig,
  ResolvedServerDevConfig,
  ResolvedServerExternalsConfig,
  ResolvedServerResolveConfig,
  ServerConfig,
  ServerDevConfig,
  TransportConfig,
} from "./types.js";

export type { PageMetadata } from "@evjs/shared/manifest";
export { type ConfigPatch, merge } from "./merge.js";
export type {
  ExtractInstalledPlugin,
  InstalledPluginRegistry,
  PagePluginOptions,
  PagePluginOptionsCheck,
} from "./plugins.js";
export type {
  StaticConfigCompatible,
  StaticConfigObject,
  StaticConfigValue,
} from "./static.js";
export type {
  BrowserToTerminal,
  ClientTarget,
  Config,
  ConfigRoute,
  ConfigRouteApplication,
  ConfigRouteApplicationDocument,
  CrossOriginLoadingPolicy,
  DevConfig,
  DevProxyPathRewrite,
  DevProxyRule,
  ExternalsConfig,
  LoggingConfig,
  OutputConfig,
  PageAnchorMetadata,
  PageFileConfig,
  PageFileDocumentConfig,
  PageRouteDiscoveryMetadata,
  PageRoutingConfig,
  PageRoutingMode,
  PolyfillConfig,
  ResolveConfig,
  ResolvedConfig,
  ResolvedConfigRoute,
  ResolvedConfigRouteApplication,
  ResolvedConfigRouteApplicationDocument,
  ResolvedDevConfig,
  ResolvedFrameworkConfig,
  ResolvedLoggingConfig,
  ResolvedOutputConfig,
  ResolvedPageRoutingConfig,
  ResolvedPolyfillConfig,
  ResolvedServerConfig,
  ResolvedServerConventionsConfig,
  ResolvedServerDevConfig,
  ResolvedServerExternalsConfig,
  ResolvedServerResolveConfig,
  ResolvedServerRscConfig,
  ResolvedServerRuntimeConfig,
  ResolvedTransportConfig,
  ServerConfig,
  ServerDevConfig,
  ServerExternalsConfig,
  ServerResolveConfig,
  ServerRscConfig,
  TransportConfig,
} from "./types.js";

/**
 * Default configuration values.
 */
export const CONFIG_DEFAULTS = {
  html: "./index.html",
  port: 3000,
  serverPort: 3001,
  serverBasepath: DEFAULT_SERVER_BASE_PATH,
  crossOriginLoading: "anonymous",
  outputClientDir: "dist/client",
  outputServerDir: "dist/server",
  pageRoot: CANONICAL_PAGE_ROUTE_ROOT,
  mount: "#app",
  browserToTerminal: "error",
} as const;

function normalizePath(value: string): string {
  const withLeadingSlash = value.startsWith("/") ? value : `/${value}`;
  return withLeadingSlash.length > 1
    ? withLeadingSlash.replace(/\/+$/, "")
    : withLeadingSlash;
}

function joinPath(basepath: string, segment: string): string {
  return `${normalizePath(basepath)}/${segment.replace(/^\/+/, "")}`;
}

function toRuntimeEndpoint(endpoint: string): string {
  return endpoint.startsWith("/") ? endpoint.slice(1) : endpoint;
}

function resolveRscEndpoint(rsc: ServerConfig["rsc"]): string | undefined {
  if (!rsc) return undefined;
  return toRuntimeEndpoint(
    normalizePath(
      assertConcreteRuntimePath(rsc.endpoint, "server.rsc.endpoint"),
    ),
  );
}

/**
 * Strictly validate author config and apply scalar defaults.
 *
 * Source discovery and plugin setting resolution happen in later build
 * phases; this function only produces their normalized input state.
 */
export function resolveConfig<TBundlerCfg = unknown>(
  userConfig?: Config<TBundlerCfg>,
): ResolvedConfig<TBundlerCfg> {
  const config = resolveRootConfig(userConfig);
  const conventions = resolveConventionsConfig(config.conventions);
  const devConfig = resolveOptionalConfigRecord<DevConfig>(config.dev, "dev");
  assertSchemaConfigKeys("dev", devConfig);
  const loggingConfig = resolveLoggingConfig(config.logging);
  const serverConfig = resolveOptionalConfigRecord<ServerConfig>(
    config.server,
    "server",
  );
  assertSchemaConfigKeys("server", serverConfig);
  const serverRscConfig = resolveServerRscConfig(serverConfig.rsc);
  const sharedResolveConfig = resolveServerResolveConfig(
    config.resolve,
    "resolve",
  );
  const sharedExternalsConfig = resolveExternalsConfig(
    config.externals,
    "externals",
  );
  const serverResolveConfig = resolveServerResolveConfig(serverConfig.resolve);
  const serverExternalsConfig = resolveExternalsConfig(
    serverConfig.externals,
    "server.externals",
  );
  const serverDevConfig = resolveOptionalConfigRecord<ServerDevConfig>(
    serverConfig.dev,
    "server.dev",
  );
  assertSchemaConfigKeys("serverDev", serverDevConfig);
  const transportConfig = resolveOptionalConfigRecord<TransportConfig>(
    config.transport,
    "transport",
  );
  assertSchemaConfigKeys("transport", transportConfig);
  const clientTarget = resolveClientTarget(config.target);
  const polyfillConfig = resolveOptionalConfigRecord<PolyfillConfig>(
    config.polyfill,
    "polyfill",
  );
  assertSchemaConfigKeys("polyfill", polyfillConfig);
  if (config.polyfill !== undefined && clientTarget === undefined) {
    throw new Error(
      "[evjs] polyfill requires target because core-js alone does not lower JavaScript syntax.",
    );
  }
  const outputConfig = resolveOptionalConfigRecord<OutputConfig>(
    config.output,
    "output",
  );
  assertSchemaConfigKeys("output", outputConfig);
  validateConventionSourceConflicts(config, conventions);

  const defaultHtml = CONFIG_DEFAULTS.html;

  const resolvedApplication = resolveConfigRouteProfile(
    config,
    defaultHtml,
    CONFIG_DEFAULTS.mount,
    CONFIG_DEFAULTS.pageRoot,
  );
  const resolvedPageRouting =
    resolvedApplication === undefined && conventions
      ? resolvePageRoutingConfig(config.routing, defaultHtml)
      : undefined;

  const resolvedServerConventions = conventions
    ? {
        globalMiddlewares: [],
      }
    : undefined;
  const clientPort =
    devConfig.port === undefined
      ? CONFIG_DEFAULTS.port
      : assertTcpPort(devConfig.port, "dev.port");
  const serverPort =
    serverDevConfig.port === undefined
      ? CONFIG_DEFAULTS.serverPort
      : assertTcpPort(serverDevConfig.port, "server.dev.port");
  const serverBasepath = normalizePath(
    serverConfig.basepath === undefined
      ? CONFIG_DEFAULTS.serverBasepath
      : assertConcreteRuntimePath(serverConfig.basepath, "server.basepath"),
  );
  const serverEndpoint = toRuntimeEndpoint(joinPath(serverBasepath, "fn"));
  const pprEndpoint = toRuntimeEndpoint(joinPath(serverBasepath, "ppr"));
  const rscEndpoint = resolveRscEndpoint(serverRscConfig);
  const devHttps = resolveDevHttpsConfig(devConfig.https);
  const serverHttps = resolveServerDevHttpsConfig(serverDevConfig.https);
  const cliShortcuts =
    assertOptionalBoolean(devConfig.cliShortcuts, "dev.cliShortcuts") ?? true;

  return {
    conventions,
    ...(clientTarget !== undefined
      ? {
          target: clientTarget,
          polyfill: resolvePolyfillConfig(polyfillConfig),
        }
      : {}),
    routing: resolvedPageRouting,
    ...(resolvedApplication
      ? {
          application: resolvedApplication,
        }
      : {}),
    dev: {
      port: clientPort,
      https: devHttps,
      proxy: resolveDevProxyRules(devConfig.proxy),
      cliShortcuts,
    },
    logging: loggingConfig,
    ...(sharedResolveConfig !== undefined
      ? { resolve: sharedResolveConfig }
      : {}),
    ...(sharedExternalsConfig !== undefined
      ? { externals: sharedExternalsConfig }
      : {}),
    server: {
      basepath: serverBasepath,
      runtime: {
        basepath: serverBasepath,
        fn: serverEndpoint,
        ppr: pprEndpoint,
        ...(rscEndpoint ? { rsc: rscEndpoint } : {}),
      },
      rsc: rscEndpoint ? { endpoint: rscEndpoint } : undefined,
      routes: conventions ? [] : undefined,
      conventions: resolvedServerConventions,
      ...(serverResolveConfig !== undefined
        ? { resolve: serverResolveConfig }
        : {}),
      ...(serverExternalsConfig !== undefined
        ? { externals: serverExternalsConfig }
        : {}),
      dev: {
        port: serverPort,
        https: serverHttps,
      },
    },
    transport: {
      baseUrl:
        transportConfig.baseUrl === undefined
          ? undefined
          : assertHttpUrl(transportConfig.baseUrl, "transport.baseUrl"),
      ...resolveTransportRequestDefaults(transportConfig),
    },
    output: {
      ...resolveOutputDirectories(outputConfig),
      crossOriginLoading:
        outputConfig.crossOriginLoading === undefined
          ? CONFIG_DEFAULTS.crossOriginLoading
          : assertCrossOriginPolicy(
              outputConfig.crossOriginLoading,
              "output.crossOriginLoading",
            ),
    },
    bundler: resolveBundlerConfig<TBundlerCfg>(config.bundler),
    plugins: resolvePluginsConfig(config.plugins),
  };
}

export function resolvePluginsConfig<TBundlerCfg = unknown>(
  plugins: unknown,
): Plugin<TBundlerCfg>[] {
  if (plugins === undefined) return [];
  if (!Array.isArray(plugins)) {
    throw new Error("[evjs] plugins must be an array of plugin objects.");
  }
  assertConfigArray(plugins, "plugins");
  const resolved: Plugin<TBundlerCfg>[] = [];
  const idsByCaseFoldedId = new Map<string, string>();
  for (let index = 0; index < plugins.length; index++) {
    const plugin = plugins[index];
    if (plugin === false || plugin === null || plugin === undefined) continue;
    const resolvedPlugin = resolvePlugin<TBundlerCfg>(plugin, index);
    const caseFoldedId = resolvedPlugin.id.toLowerCase();
    const existingId = idsByCaseFoldedId.get(caseFoldedId);
    if (existingId !== undefined) {
      throw new Error(
        `[evjs] Duplicate plugin id "${resolvedPlugin.id}" conflicts with "${existingId}". Plugin ids must be globally unique, including on case-insensitive filesystems.`,
      );
    }
    idsByCaseFoldedId.set(caseFoldedId, resolvedPlugin.id);
    resolved.push(resolvedPlugin);
  }
  return resolved;
}

function resolvePlugin<TBundlerCfg = unknown>(
  plugin: unknown,
  index: number,
): Plugin<TBundlerCfg> {
  const path = `plugins[${index}]`;
  const pluginDescriptor = assertPlainConfigRecord(
    plugin,
    path,
    "a plugin object",
    definedPluginRuntimeMetadata,
  );
  assertSchemaConfigKeys("plugin", pluginDescriptor, path, (key) =>
    isPluginLifecycleDescriptorField(key)
      ? `[evjs] ${path}.${key} is not a Plugin descriptor field. Return the hook from ${path}.setup() instead.`
      : undefined,
  );
  const {
    id: rawId,
    dependencies: rawDependencies,
    optionalDependencies: rawOptionalDependencies,
    enforce: rawEnforce,
    configure: rawConfigure,
    setup: rawSetup,
    cliShortcuts: rawCliShortcuts,
    emitIR: rawEmitIR,
  } = pluginDescriptor;

  if (rawConfigure !== undefined) {
    assertFunction<NonNullable<Plugin<TBundlerCfg>["configure"]>>(
      rawConfigure,
      `${path}.configure`,
    );
  }
  if (rawSetup !== undefined) {
    assertFunction<NonNullable<Plugin<TBundlerCfg>["setup"]>>(
      rawSetup,
      `${path}.setup`,
    );
  }
  if (rawCliShortcuts !== undefined) {
    assertFunction<NonNullable<Plugin<TBundlerCfg>["cliShortcuts"]>>(
      rawCliShortcuts,
      `${path}.cliShortcuts`,
    );
  }
  if (rawEmitIR !== undefined) {
    assertFunction<NonNullable<Plugin<TBundlerCfg>["emitIR"]>>(
      rawEmitIR,
      `${path}.emitIR`,
    );
  }
  assertPluginId(rawId, `${path}.id`);
  const dependencies =
    rawDependencies === undefined
      ? undefined
      : clonePluginIdArray(rawDependencies, `${path}.dependencies`);
  const optionalDependencies =
    rawOptionalDependencies === undefined
      ? undefined
      : clonePluginIdArray(
          rawOptionalDependencies,
          `${path}.optionalDependencies`,
        );
  if (dependencies !== undefined && optionalDependencies !== undefined) {
    assertDisjointPluginDependencies(dependencies, optionalDependencies, path);
  }
  if (dependencies?.includes(rawId)) {
    throw new Error(
      `[evjs] ${path}.dependencies must not contain the plugin's own id "${rawId}".`,
    );
  }
  if (optionalDependencies?.includes(rawId)) {
    throw new Error(
      `[evjs] ${path}.optionalDependencies must not contain the plugin's own id "${rawId}".`,
    );
  }

  const resolved: Plugin<TBundlerCfg> = {
    id: rawId,
    ...(dependencies !== undefined
      ? { dependencies: Object.freeze(dependencies) }
      : {}),
    ...(optionalDependencies !== undefined
      ? { optionalDependencies: Object.freeze(optionalDependencies) }
      : {}),
    ...(rawEnforce !== undefined
      ? {
          enforce: assertPluginEnforce(rawEnforce, `${path}.enforce`),
        }
      : {}),
    ...(rawConfigure !== undefined ? { configure: rawConfigure } : {}),
    ...(rawSetup !== undefined ? { setup: rawSetup } : {}),
    ...(rawCliShortcuts !== undefined ? { cliShortcuts: rawCliShortcuts } : {}),
    ...(rawEmitIR !== undefined ? { emitIR: rawEmitIR } : {}),
  };
  copyDefinedPluginRuntime(plugin as Plugin<TBundlerCfg>, resolved);
  return Object.freeze(resolved);
}

function assertDisjointPluginDependencies(
  dependencies: string[],
  optionalDependencies: string[],
  path: string,
): void {
  const requiredNames = new Set(dependencies);
  const duplicate = optionalDependencies.find((name) =>
    requiredNames.has(name),
  );
  if (duplicate !== undefined) {
    throw new Error(
      `[evjs] ${path}.optionalDependencies must not repeat required dependency "${duplicate}".`,
    );
  }
}

export function resolveBundlerConfig<TBundlerCfg = unknown>(
  bundler: unknown,
  path = "bundler",
): BundlerAdapter<TBundlerCfg> | undefined {
  if (bundler === undefined) return undefined;
  assertBundlerAdapter<TBundlerCfg>(bundler, path);
  return bundler;
}

function assertBundlerAdapter<TBundlerCfg = unknown>(
  value: unknown,
  path: string,
): asserts value is BundlerAdapter<TBundlerCfg> {
  const bundlerConfig = assertPlainConfigRecord(
    value,
    path,
    "a bundler adapter object",
  );
  assertSchemaConfigKeys("bundler", bundlerConfig, path);
  assertTrimmedNonEmptyString(bundlerConfig.name, `${path}.name`);
  validateBundlerCapabilities(
    bundlerConfig.capabilities,
    `${path}.capabilities`,
  );
  if (bundlerConfig.devClientListener !== undefined) {
    const listenerPath = `${path}.devClientListener`;
    const listener = assertPlainConfigRecord(
      bundlerConfig.devClientListener,
      listenerPath,
      "a development client listener object",
    );
    assertKnownConfigKeys(
      listener,
      new Set(["createSelfSignedCertificate"]),
      listenerPath,
      "createSelfSignedCertificate",
    );
    if (listener.createSelfSignedCertificate !== undefined) {
      assertFunction(
        listener.createSelfSignedCertificate,
        `${listenerPath}.createSelfSignedCertificate`,
      );
    }
  }
  assertFunction<BundlerAdapter<TBundlerCfg>["build"]>(
    bundlerConfig.build,
    `${path}.build`,
  );
  assertFunction<BundlerAdapter<TBundlerCfg>["dev"]>(
    bundlerConfig.dev,
    `${path}.dev`,
  );
  if (bundlerConfig.analyze !== undefined) {
    assertFunction<NonNullable<BundlerAdapter<TBundlerCfg>["analyze"]>>(
      bundlerConfig.analyze,
      `${path}.analyze`,
    );
  }
}

function validateBundlerCapabilities(value: unknown, path: string): void {
  const capabilities = assertPlainConfigRecord(
    value,
    path,
    "a bundler capabilities object",
  );
  assertSchemaConfigKeys("bundlerCapabilities", capabilities, path);
  const build = assertPlainConfigRecord(
    capabilities.build,
    `${path}.build`,
    "a build capabilities object",
  );
  assertSchemaConfigKeys("bundlerBuildCapabilities", build, `${path}.build`);
  for (const key of CONFIG_KEY_SCHEMAS.bundlerBuildCapabilities.keys) {
    assertRequiredBoolean(build[key], `${path}.build.${key}`);
  }
  if (capabilities.dev === undefined) return;
  const dev = assertPlainConfigRecord(
    capabilities.dev,
    `${path}.dev`,
    "a development capabilities object",
  );
  assertSchemaConfigKeys("bundlerDevCapabilities", dev, `${path}.dev`);
  assertRequiredBoolean(dev.clientMiddleware, `${path}.dev.clientMiddleware`);
  assertOptionalBoolean(dev.spaPageChanges, `${path}.dev.spaPageChanges`);
}

function assertRequiredBoolean(
  value: unknown,
  path: string,
): asserts value is boolean {
  if (typeof value === "boolean") return;
  throw new Error(`[evjs] ${path} must be a boolean.`);
}

function resolveRootConfig<TBundlerCfg = unknown>(
  config: Config<TBundlerCfg> | undefined,
): Config<TBundlerCfg> {
  if (config === undefined) return {};
  const rootConfig = assertPlainConfigRecord(
    config,
    "config",
    "a config object",
  );
  assertSchemaConfigKeys("root", rootConfig);
  return rootConfig as Config<TBundlerCfg>;
}

function resolveConventionsConfig(conventions: unknown): boolean {
  if (conventions === undefined) return true;
  if (typeof conventions === "boolean") return conventions;
  throw new Error("[evjs] conventions must be a boolean.");
}

function validateConventionSourceConflicts<TBundlerCfg>(
  config: Config<TBundlerCfg>,
  conventions: boolean,
): void {
  if (conventions) return;

  const conflicts = [
    config.routing !== undefined ? "routing" : undefined,
  ].filter((value): value is string => value !== undefined);
  if (conflicts.length === 0) return;

  throw new Error(
    `[evjs] conventions: false cannot be combined with ${conflicts.join(
      " or ",
    )}. Remove the file-convention declaration when using the global opt-out. application.routes remains available as an explicit SPA route-tree input.`,
  );
}

function resolveOptionalConfigRecord<T>(value: unknown, path: string): T {
  if (value === undefined) return {} as T;
  return assertPlainConfigRecord(value, path, "a config object") as T;
}

function resolveLoggingConfig(
  logging: Config["logging"],
): ResolvedLoggingConfig {
  if (logging === false) {
    return { browserToTerminal: false };
  }
  const loggingConfig = resolveOptionalConfigRecord<LoggingConfig>(
    logging,
    "logging",
  );
  assertSchemaConfigKeys("logging", loggingConfig);
  return {
    browserToTerminal: resolveBrowserToTerminal(
      loggingConfig.browserToTerminal,
    ),
  };
}

function resolveBrowserToTerminal(value: unknown): BrowserToTerminal {
  if (value === undefined) return CONFIG_DEFAULTS.browserToTerminal;
  if (typeof value === "boolean" || value === "error" || value === "warn") {
    return value;
  }
  throw new Error(
    '[evjs] logging.browserToTerminal must be a boolean, "error", or "warn" when provided.',
  );
}

function resolveServerRscConfig(rsc: unknown): ServerConfig["rsc"] {
  if (rsc === undefined) return undefined;
  if (typeof rsc === "boolean") {
    throw new Error(
      "[evjs] server.rsc is an endpoint override, not an enable switch. Enable RSC with rsc: true in page.config.ts, or provide server.rsc.endpoint to override its derived path.",
    );
  }
  const rscConfig = assertPlainConfigRecord(
    rsc,
    "server.rsc",
    "a server RSC object",
  );
  assertSchemaConfigKeys("serverRsc", rscConfig);
  if (rscConfig.endpoint === undefined) {
    throw new Error("[evjs] server.rsc.endpoint is required.");
  }
  return {
    endpoint: rscConfig.endpoint as string,
  };
}

function resolveServerResolveConfig(
  value: unknown,
  configPath = "server.resolve",
): ResolvedServerResolveConfig | undefined {
  if (value === undefined) return undefined;
  const resolve = assertPlainConfigRecord(
    value,
    configPath,
    "a resolve object",
  );
  assertSchemaConfigKeys("serverResolve", resolve, configPath);

  return {
    ...(resolve.alias === undefined
      ? {}
      : {
          alias: resolveStringRecord(resolve.alias, `${configPath}.alias`),
        }),
  };
}

function resolveExternalsConfig(
  value: unknown,
  path: string,
): ResolvedServerExternalsConfig | undefined {
  return value === undefined ? undefined : resolveStringRecord(value, path);
}

function resolveStringRecord(
  value: unknown,
  path: string,
): Record<string, string> {
  const record = assertPlainConfigRecord(value, path, "a string map");
  return Object.fromEntries(
    Object.entries(record).map(([key, rawValue]) => [
      assertTrimmedNonEmptyString(key, `${path} key`),
      assertTrimmedNonEmptyString(rawValue, `${path}[${JSON.stringify(key)}]`),
    ]),
  );
}

function resolveTransportRequestDefaults(
  transport: TransportConfig,
): Pick<TransportConfig, "headers" | "credentials"> {
  const defaults: Pick<TransportConfig, "headers" | "credentials"> = {};
  if (transport.credentials !== undefined) {
    if (!["omit", "same-origin", "include"].includes(transport.credentials)) {
      throw new Error(
        '[evjs] transport.credentials must be "omit", "same-origin", or "include".',
      );
    }
    defaults.credentials = transport.credentials;
  }
  if (transport.headers !== undefined) {
    const headers = assertPlainConfigRecord(
      transport.headers,
      "transport.headers",
      "a string-valued header object",
    );
    if (Object.values(headers).some((value) => typeof value !== "string")) {
      throw new Error("[evjs] transport.headers must contain string values.");
    }
    defaults.headers = Object.fromEntries(
      new Headers(headers as Record<string, string>),
    );
  }
  return defaults;
}

function resolveClientTarget(target: unknown): ClientTarget | undefined {
  if (target === undefined) return undefined;
  const targetConfig = assertPlainConfigRecord(
    target,
    "target",
    "a browser target object",
  );
  assertSchemaConfigKeys("clientTarget", targetConfig);
  return {
    android: assertMinimumBrowserVersion(
      targetConfig.android,
      "target.android",
      CLIENT_TARGET_MINIMUM.android,
    ),
    ios: assertMinimumBrowserVersion(
      targetConfig.ios,
      "target.ios",
      CLIENT_TARGET_MINIMUM.ios,
    ),
  };
}

function assertMinimumBrowserVersion(
  value: unknown,
  path: string,
  minimum: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`[evjs] ${path} must be a finite number.`);
  }
  if (value < minimum) {
    throw new Error(`[evjs] ${path} must be at least ${minimum}.`);
  }
  return value;
}

function resolvePolyfillConfig(
  polyfill: PolyfillConfig,
): ResolvedPolyfillConfig {
  if (polyfill.coreJs === undefined) return { coreJs: "bundled" };
  return {
    coreJs: {
      source: "umd",
      url: assertHttpUrl(polyfill.coreJs, "polyfill.coreJs"),
    },
  };
}

function resolvePageRoutingConfig(
  routing: Config["routing"] | boolean | null,
  defaultHtml: string,
): ResolvedPageRoutingConfig | undefined {
  if (routing === undefined) return undefined;
  if (routing === false) {
    throw new Error(
      "[evjs] routing must be an object with mode. Use top-level conventions: false to disable all file conventions.",
    );
  }
  if (routing === true) {
    throw new Error(
      '[evjs] routing must be an object. Use routing: { mode: "spa" } or routing: { mode: "mpa" } to enable canonical Page discovery.',
    );
  }
  const options = assertPlainConfigRecord(
    routing,
    "routing",
    "a routing object",
  );
  assertSchemaConfigKeys("pageRouting", options);
  const mode = resolvePageRoutingMode(options.mode);
  if (mode === "mpa" && options.basepath !== undefined) {
    throw new Error(
      '[evjs] routing.basepath is only supported with routing.mode: "spa".',
    );
  }
  if (
    options.lazyRoutes !== undefined &&
    typeof options.lazyRoutes !== "boolean"
  ) {
    throw new Error("[evjs] routing.lazyRoutes must be a boolean.");
  }
  if (mode === "mpa" && options.lazyRoutes !== undefined) {
    throw new Error(
      '[evjs] routing.lazyRoutes is only supported with routing.mode: "spa".',
    );
  }
  return {
    mode,
    ...(options.basepath !== undefined
      ? { basepath: assertPageRoutingBasepath(options.basepath) }
      : {}),
    ...(options.lazyRoutes === true ? { lazyRoutes: true } : {}),
    html:
      options.html === undefined
        ? defaultHtml
        : assertNonEmptyString(options.html, "routing.html"),
    mount:
      options.mount === undefined
        ? CONFIG_DEFAULTS.mount
        : assertNonEmptyString(options.mount, "routing.mount"),
    routes: [],
  };
}

function resolvePageRoutingMode(mode: unknown): PageRoutingMode {
  if (mode === undefined) {
    throw new Error(
      '[evjs] routing.mode is required and must be "spa" or "mpa".',
    );
  }
  if (mode === "spa" || mode === "mpa") return mode;
  throw new Error('[evjs] routing.mode must be "spa" or "mpa".');
}

function assertPageRoutingBasepath(value: unknown): string {
  return normalizePath(assertConcreteRuntimePath(value, "routing.basepath"));
}

function assertCrossOriginPolicy(
  value: unknown,
  path: string,
): CrossOriginLoadingPolicy {
  if (value === false || value === "anonymous" || value === "use-credentials") {
    return value;
  }
  throw new Error(
    `[evjs] ${path} must be false, "anonymous", or "use-credentials".`,
  );
}

function resolveOutputDirectories(
  outputConfig: OutputConfig,
): Pick<ResolvedOutputConfig, "client" | "server"> {
  const client =
    outputConfig.client === undefined
      ? CONFIG_DEFAULTS.outputClientDir
      : assertFrameworkOutputDirectory(outputConfig.client, "output.client");
  const server =
    outputConfig.server === undefined
      ? CONFIG_DEFAULTS.outputServerDir
      : assertFrameworkOutputDirectory(outputConfig.server, "output.server");

  assertSeparateFrameworkOutputDirectories({ client, server });

  return { client, server };
}

function resolveDevHttpsConfig(
  https: DevConfig["https"],
): ResolvedDevConfig["https"] {
  if (https === undefined) return false;
  if (typeof https === "boolean") return https;
  const httpsConfig = assertPlainConfigRecord(
    https,
    "dev.https",
    "an HTTPS config object",
  );
  assertSchemaConfigKeys("https", httpsConfig, "dev.https");
  return {
    key: assertNonEmptyString(httpsConfig.key, "dev.https.key"),
    cert: assertNonEmptyString(httpsConfig.cert, "dev.https.cert"),
  };
}

function resolveServerDevHttpsConfig(
  https: ServerDevConfig["https"],
): ResolvedServerDevConfig["https"] {
  if (https === undefined || https === false) return false;
  const httpsConfig = assertPlainConfigRecord(
    https,
    "server.dev.https",
    "an HTTPS config object",
  );
  assertSchemaConfigKeys("https", httpsConfig, "server.dev.https");
  return {
    key: assertNonEmptyString(httpsConfig.key, "server.dev.https.key"),
    cert: assertNonEmptyString(httpsConfig.cert, "server.dev.https.cert"),
  };
}

function resolveDevProxyRules(proxy: DevConfig["proxy"]): DevProxyRule[] {
  if (proxy === undefined) return [];
  if (!Array.isArray(proxy)) {
    throw new Error("[evjs] dev.proxy must be an array of proxy rules.");
  }
  assertConfigArray(proxy, "dev.proxy");
  return proxy.map((rule, index) => resolveDevProxyRule(rule, index));
}

function resolveDevProxyRule(rule: unknown, index: number): DevProxyRule {
  const path = `dev.proxy[${index}]`;
  const ruleConfig = assertPlainConfigRecord(rule, path, "a proxy rule object");
  assertSchemaConfigKeys("devProxyRule", ruleConfig, path);
  const context = clonePathPatterns(ruleConfig.context, `${path}.context`);
  const pathRewrite = resolveDevProxyPathRewrite(
    ruleConfig.pathRewrite,
    `${path}.pathRewrite`,
  );
  const changeOrigin = assertOptionalBoolean(
    ruleConfig.changeOrigin,
    `${path}.changeOrigin`,
  );
  const secure = assertOptionalBoolean(ruleConfig.secure, `${path}.secure`);

  return {
    context,
    target: assertHttpUrl(ruleConfig.target, `${path}.target`),
    ...(pathRewrite !== undefined ? { pathRewrite } : {}),
    ...(changeOrigin !== undefined ? { changeOrigin } : {}),
    ...(secure !== undefined ? { secure } : {}),
  };
}

function resolveDevProxyPathRewrite(
  value: unknown,
  path: string,
): DevProxyPathRewrite | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "function") {
    return value as (path: string) => string;
  }

  const rules = assertPlainConfigRecord(
    value,
    path,
    "a path rewrite object or function",
  );
  const resolved: Record<string, string> = {};
  for (const [pattern, replacement] of Object.entries(rules)) {
    if (typeof replacement !== "string") {
      throw new Error(
        `[evjs] ${path}[${JSON.stringify(pattern)}] must be a string.`,
      );
    }
    resolved[pattern] = replacement;
  }
  return resolved;
}

function assertTcpPort(value: number, path: string): number {
  if (Number.isInteger(value) && value >= 1 && value <= 65535) return value;
  throw new Error(
    `[evjs] ${path} must be an integer TCP port from 1 to 65535.`,
  );
}

function assertHttpUrl(value: unknown, path: string): string {
  const error = getAbsoluteHttpUrlValidationError(value);
  if (error) {
    throw new Error(`[evjs] ${path} ${formatAbsoluteHttpUrlError(error)}`);
  }
  return value as string;
}

function formatAbsoluteHttpUrlError(
  error: AbsoluteHttpUrlValidationError,
): string {
  switch (error) {
    case "empty":
      return "must be a non-empty string.";
    case "whitespace":
      return "must not contain leading or trailing whitespace.";
    case "not-absolute-http-url":
      return "must be an absolute http(s) URL.";
  }
}

function assertRoutePath(value: unknown, path: string): string {
  const error = getPathPatternValidationError(value);
  if (!error) return value as string;
  throw new Error(`[evjs] ${path} ${formatRoutePathValidationError(error)}`);
}

function assertConcreteRuntimePath(value: unknown, field: string): string {
  const pathname = assertRoutePath(value, field);
  const error = getConcreteRuntimePathSegmentValidationError(pathname);
  if (error) {
    throw new Error(
      `[evjs] ${field} ${formatConcreteRuntimePathSegmentValidationError(error)}`,
    );
  }
  return pathname;
}

function formatRoutePathValidationError(
  error: PathPatternValidationError,
): string {
  switch (error) {
    case "empty":
      return "must be a non-empty string.";
    case "missing-leading-slash":
      return 'must start with "/".';
    case "whitespace":
      return "must not contain whitespace.";
    case "query-or-hash":
      return "must not include a query string or hash.";
  }
}

function assertOptionalBoolean(
  value: unknown,
  path: string,
): boolean | undefined {
  if (value === undefined || typeof value === "boolean") return value;
  throw new Error(`[evjs] ${path} must be a boolean when provided.`);
}

function assertFunction<
  TFunction extends (...args: never[]) => unknown = (
    ...args: never[]
  ) => unknown,
>(value: unknown, path: string): asserts value is TFunction {
  if (typeof value === "function") return;
  throw new Error(`[evjs] ${path} must be a function.`);
}

function assertPluginEnforce(value: unknown, path: string): Plugin["enforce"] {
  if (value === "pre" || value === "normal" || value === "post") {
    return value;
  }
  throw new Error(`[evjs] ${path} must be "pre", "normal", or "post".`);
}

function clonePluginIdArray(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`[evjs] ${path} must be an array of plugin ids.`);
  }
  assertConfigArray(value, path);
  const seen = new Set<string>();
  return value.map((item, index) => {
    assertPluginId(item, `${path}[${index}]`);
    if (seen.has(item)) {
      throw new Error(
        `[evjs] ${path} must not contain duplicate plugin id "${item}".`,
      );
    }
    seen.add(item);
    return item;
  });
}

function clonePathPatterns(value: unknown, path: string): string[] {
  if (Array.isArray(value)) {
    assertConfigArray(value, path);
  }
  const error = getPathPatternListValidationError(value);
  if (error) throwPathPatternListError(error, path);
  return [...(value as string[])];
}

function throwPathPatternListError(
  error: PathPatternListValidationError,
  path: string,
): never {
  switch (error.kind) {
    case "not-array":
      throw new Error(`[evjs] ${path} must be an array of path patterns.`);
    case "empty-array":
      throw new Error(`[evjs] ${path} must contain at least one path.`);
    case "duplicate-pattern":
      throw new Error(
        `[evjs] ${path} must not contain duplicate pattern "${error.pattern}".`,
      );
    case "invalid-pattern":
      throwPathPatternError(error.value, error.error, path);
  }
}

function throwPathPatternError(
  value: unknown,
  error: PathPatternValidationError,
  path: string,
): never {
  if (error === "empty" || typeof value !== "string") {
    throw new Error(`[evjs] ${path} must contain only non-empty strings.`);
  }
  if (error === "whitespace") {
    throw new Error(
      `[evjs] ${path} pattern "${value}" must not contain whitespace.`,
    );
  }
  if (error === "missing-leading-slash") {
    throw new Error(`[evjs] ${path} pattern "${value}" must start with "/".`);
  }
  throw new Error(
    `[evjs] ${path} pattern "${value}" must not include a query string or hash.`,
  );
}

/**
 * Define the evjs framework configuration with type inference.
 *
 * Custom-bundler configs must keep `bundler` statically required. This avoids
 * typing plugins for one adapter while an optional adapter falls back to the
 * framework default at runtime.
 *
 * @param config - The framework configuration object.
 * @returns The exact same configuration object.
 */
type InferBundlerConfig<TBundler> = [TBundler] extends [
  BundlerAdapter<infer TBundlerCfg>,
]
  ? TBundlerCfg
  : never;

export function defineConfig<
  const TConfig extends { readonly bundler: object },
>(
  config: TConfig &
    Config<InferBundlerConfig<TConfig["bundler"]>> &
    Record<
      Exclude<
        keyof TConfig,
        keyof Config<InferBundlerConfig<TConfig["bundler"]>>
      >,
      never
    >,
): TConfig;
export function defineConfig<const TConfig extends object>(
  config: TConfig & { readonly bundler?: Config["bundler"] } & Config &
    Record<Exclude<keyof TConfig, keyof Config>, never>,
): TConfig;
export function defineConfig(config: object): object {
  return config;
}

/**
 * Define the build-time configuration colocated with a canonical `page.*`
 * anchor while preserving installed-plugin value inference.
 */
export function definePageConfig<const TConfig extends PageFileConfig>(
  config: TConfig &
    Record<Exclude<keyof TConfig, keyof PageFileConfig>, never> &
    PageFileConfigPluginCheck<TConfig>,
): TConfig {
  return config;
}
