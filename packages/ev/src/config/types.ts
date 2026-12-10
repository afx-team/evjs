import type {
  HydrationMode,
  PageMetadata,
  PageRouteNode,
  PrerenderConfig,
  RenderMode,
  ResolvePlan,
  ServerMiddlewareNode,
  ServerRouteNode,
} from "@evjs/shared/manifest";
import type { BundlerAdapter } from "../_internal/build/bundler/contracts.js";
import type { Plugin } from "../plugin/contracts.js";
import type { PagePluginOptions, PagePluginOptionsCheck } from "./plugins.js";

/** Resolved dev server configuration (all defaults applied). */
export interface ResolvedDevConfig {
  /** Client dev server port. */
  port: number;
  /** HTTPS configuration. */
  https: boolean | { key: string; cert: string };
  /** Dev proxy rules. */
  proxy: DevProxyRule[];
  /**
   * Whether the interactive CLI shortcuts engine is enabled (default `true`).
   * Shortcuts themselves are contributed by plugins through descriptor-level
   * `cliShortcuts()` contributions; this flag only gates the engine.
   */
  cliShortcuts: boolean;
}

/** Browser log forwarding levels supported during development. */
export type BrowserToTerminal = boolean | "error" | "warn";

/** Resolved framework logging configuration (all defaults applied). */
export interface ResolvedLoggingConfig {
  /** Forward browser console output to the development terminal. */
  browserToTerminal: BrowserToTerminal;
}

/** Proxy rule for the dev server. */
export interface DevProxyRule {
  context: string[];
  target: string;
  pathRewrite?: DevProxyPathRewrite;
  changeOrigin?: boolean;
  secure?: boolean;
}

export type DevProxyPathRewrite =
  | Record<string, string>
  | ((path: string) => string);

/** Resolved server dev configuration (all defaults applied). */
export interface ResolvedServerDevConfig {
  /** API server port (dev mode). */
  port: number;
  /** HTTPS for the API server. */
  https: { key: string; cert: string } | false;
}

/** Resolved server configuration (all defaults applied). */
export interface ResolvedServerConfig {
  /** Framework server runtime base path. */
  basepath: string;
  /** Derived framework server runtime paths. */
  runtime: ResolvedServerRuntimeConfig;
  /** RSC Flight endpoint configuration when enabled. */
  rsc?: ResolvedServerRscConfig;
  /** @internal Request Routes discovered from the canonical `src/apis` tree. */
  routes?: ServerRouteNode[];
  /** Framework-managed server conventions, when enabled. */
  conventions?: ResolvedServerConventionsConfig;
  /** Server dev options. */
  dev: ResolvedServerDevConfig;
  /** Module resolution overrides applied only to server build entries. */
  resolve?: ResolvedServerResolveConfig;
  /** External modules applied only to server build entries. */
  externals?: ResolvedServerExternalsConfig;
}

export type ResolvedServerResolveConfig = ServerResolveConfig;

export type ResolvedServerExternalsConfig = ServerExternalsConfig;

export interface ResolvedServerRuntimeConfig {
  basepath: string;
  fn: string;
  ppr: string;
  rsc?: string;
}

/**
 * A version of Config where all fields with defaults are guaranteed.
 */
export interface ResolvedConfig<TBundlerCfg = unknown> {
  /** Module aliases shared by client and server builds. */
  resolve?: ResolveConfig;
  /** External modules shared by client and server builds. */
  externals?: ExternalsConfig;
  /** Whether framework file conventions are enabled. */
  conventions: boolean;
  /** Framework-owned browser compilation target, when explicitly enabled. */
  target?: ClientTarget;
  /** Browser polyfill mode derived from the enabled client target. */
  polyfill?: ResolvedPolyfillConfig;
  /** Emitted HTML and asset-tag output options. */
  output: ResolvedOutputConfig;
  /** Framework-managed page routing declaration, when enabled. */
  routing?: ResolvedPageRoutingConfig;
  /** @internal Normalized explicit SPA route-tree input. */
  application?: ResolvedConfigRouteApplication;
  /** Client dev server options. */
  dev: ResolvedDevConfig;
  /** Framework logging options. */
  logging: ResolvedLoggingConfig;
  /** Server configuration. */
  server: ResolvedServerConfig;
  /** Browser-to-server transport configuration. */
  transport: ResolvedTransportConfig;
  /** Bundler adapter. Core leaves this unset; `@evjs/cli` supplies Utoopack. */
  bundler?: BundlerAdapter<TBundlerCfg>;
  /** Active plugins. */
  plugins: Plugin<TBundlerCfg>[];
}

/**
 * Framework config exposed to plugin lifecycle and bundler contexts.
 *
 * This is the config snapshot exposed to setup, lifecycle, contribution, and
 * bundler contexts.
 */
export type ResolvedFrameworkConfig<TBundlerCfg = unknown> =
  ResolvedConfig<TBundlerCfg>;

/**
 * evjs framework configuration.
 */
export interface Config<TBundlerCfg = unknown> {
  /** Module aliases shared by client and server builds. */
  resolve?: ResolveConfig;
  /** External modules shared by client and server builds. */
  externals?: ExternalsConfig;
  /**
   * Enable framework file conventions.
   *
   * Defaults to `true`. Set to `false` to disable framework filesystem
   * discovery as one unit. Explicit `application.routes`, reachable
   * `"use server"` modules, and plugin contributions remain graph inputs.
   * Individual Page, route, layout, and middleware conventions cannot be
   * disabled independently.
   */
  conventions?: boolean;

  /** Enable a framework-owned production browser compilation target. */
  target?: ClientTarget;

  /** Override the polyfill source used by an enabled client target. */
  polyfill?: PolyfillConfig;

  /** Emitted HTML and asset-tag output options. */
  output?: OutputConfig;

  /** Client dev server options. */
  dev?: DevConfig;

  /**
   * Framework logging options. Set to `false` to disable configurable logging.
   * Essential CLI lifecycle messages and fatal diagnostics are unaffected.
   */
  logging?: LoggingConfig | false;

  /** Server configuration. */
  server?: ServerConfig;

  /**
   * Browser-to-server transport options.
   *
   * Same-origin applications do not need this. Set `baseUrl` only when the
   * browser runtime calls a framework server hosted on another origin.
   */
  transport?: TransportConfig;

  /**
   * Framework-managed Page routing.
   *
   * Set only `mode` to choose SPA or MPA materialization. Both modes discover
   * the same `page.*`-anchored Page tree under `src/pages`; changing the mode
   * does not change Page identity or private directory scope.
   *
   * Discovery runs only when `routing` is explicitly present. Omission never
   * scans `src/pages`.
   */
  routing?: PageRoutingConfig;

  /**
   * Explicit SPA route-tree input.
   *
   * It cannot be combined with file-convention `routing`; both inputs
   * normalize into the same CoreGraph model.
   */
  application?: ConfigRouteApplication;

  /** Bundler adapter. Core leaves this unset; `@evjs/cli` supplies Utoopack. */
  bundler?: BundlerAdapter<TBundlerCfg>;

  /**
   * Application-owned framework plugin installation.
   *
   * Plugins may extend framework behavior or modify bundler configuration,
   * but their configure hooks cannot change this list.
   */
  plugins?: readonly (Plugin<TBundlerCfg> | false | null | undefined)[];
}

/** Client dev server options. */
export interface DevConfig {
  /** Client dev server port. Default: 3000. */
  port?: number;
  /**
   * Enable HTTPS. An explicit key/cert pair may contain PEM strings or file
   * paths when the selected bundler adapter supports custom certificates.
   */
  https?: boolean | { key: string; cert: string };
  /**
   * User-defined client dev server proxy rules for backend services.
   * Framework routes and runtime endpoints are derived from the BuildPlan and
   * are not included here.
   */
  proxy?: DevProxyRule[];
  /**
   * Interactive CLI keyboard shortcuts while `ev dev` runs. `false` disables
   * the engine (default `true`). Shortcuts themselves are registered by plugins
   * through descriptor-level `cliShortcuts()` contributions — core ships none.
   * The engine is always a no-op in CI and non-TTY contexts, regardless of
   * this option.
   */
  cliShortcuts?: boolean;
}

/** Framework logging options. */
export interface LoggingConfig {
  /**
   * Forward browser console output to the terminal while `ev dev` runs.
   *
   * - `false`: disable browser log forwarding
   * - `true`: forward all standard browser console levels
   * - `"warn"`: forward warnings and errors
   * - `"error"`: forward errors only (default)
   */
  browserToTerminal?: BrowserToTerminal;
}

/** Server configuration. */
export interface ServerConfig {
  /**
   * Framework server runtime base path. Defaults to "/__evjs".
   *
   * Server function, PPR, and RSC endpoints are derived from this path.
   */
  basepath?: string;
  /**
   * Optional RSC Flight endpoint override.
   *
   * RSC is enabled by a Page's `page.config.ts`, not by server config.
   */
  rsc?: ServerRscConfig;
  /** Module resolution overrides applied only to server build entries. */
  resolve?: ServerResolveConfig;
  /** External modules applied only to server build entries. */
  externals?: ServerExternalsConfig;
  /** Server dev options. */
  dev?: ServerDevConfig;
}

export type ResolveConfig = Pick<ResolvePlan, "alias">;
export type ExternalsConfig = Record<string, string>;
export type ServerResolveConfig = ResolveConfig;

export type ServerExternalsConfig = ExternalsConfig;

export interface ServerRscConfig {
  /** RSC Flight endpoint path override. */
  endpoint: string;
}

export interface ResolvedServerRscConfig {
  endpoint: string;
}

export interface ResolvedServerConventionsConfig {
  globalMiddlewares: ServerMiddlewareNode[];
}

export interface TransportConfig {
  /** Absolute HTTP(S) server URL used by the browser runtime. */
  baseUrl?: string;
  /** Browser request defaults; headers must be serializable string values. */
  credentials?: "omit" | "same-origin" | "include";
  headers?: Record<string, string>;
}

export interface ResolvedTransportConfig extends TransportConfig {}

/** Browser versions supported by framework-owned client compilation. */
export interface ClientTarget {
  android: number;
  ios: number;
}

/**
 * Framework-managed polyfills coupled to the configured client target.
 */
export interface PolyfillConfig {
  /**
   * Absolute HTTP(S) URL for an external core-js UMD bundle. Omit this field
   * to bundle the framework-owned core-js runtime into every production client
   * entry.
   */
  coreJs?: string;
}

export interface ResolvedPolyfillConfig {
  coreJs: "bundled" | { source: "umd"; url: string };
}

export type CrossOriginLoadingPolicy = false | "anonymous" | "use-credentials";

export interface OutputConfig {
  /**
   * Project-relative directory for browser/public build artifacts. It must be
   * a strict descendant of the BuildPlan distDir, must not contain dot
   * segments, and must not overlap `server`. Default: "dist/client".
   */
  client?: string;
  /**
   * Project-relative directory for framework server build artifacts. It must
   * be a strict descendant of the BuildPlan distDir, must not contain dot
   * segments, and must not overlap `client`. Default: "dist/server".
   */
  server?: string;
  /**
   * Adds a `crossorigin` attribute to JavaScript and CSS asset tags in emitted
   * HTML documents and configures the browser chunk loader to use the same
   * policy for dynamically loaded chunks. Default: "anonymous".
   */
  crossOriginLoading?: CrossOriginLoadingPolicy;
}

export interface ResolvedOutputConfig {
  client: string;
  server: string;
  crossOriginLoading: CrossOriginLoadingPolicy;
}

export interface PageRoutingConfig {
  /**
   * Page materialization mode.
   *
   * Both values use the same `page.*` Page tree. `spa` builds one client-routed
   * application; `mpa` builds one independent document per Page.
   */
  mode: PageRoutingMode;
  /**
   * Browser route prefix for SPA Pages.
   *
   * Route declarations remain application-relative. This option is valid only
   * with `mode: "spa"`; omit it when the SPA is served from the origin root.
   */
  basepath?: string;
  /** HTML template for generated page routes. Default: "./index.html". */
  html?: string;
  /** Mount selector for generated page routes. Default: "#app". */
  mount?: string;
  /**
   * Split SPA page route modules into dynamic `import()` chunks loaded on demand.
   *
   * Valid only with `mode: "spa"`. Default: `false`.
   */
  lazyRoutes?: boolean;
}

export type PageRoutingMode = "spa" | "mpa";

interface PageFileConfigBase extends PageMetadata {
  /** Prerender behavior for SSR/SSG Pages. */
  readonly prerender?: PrerenderConfig;
  /** Enable React Server Components. Requires `render: "ssr"`. */
  readonly rsc?: true;
  /** Settings for plugins installed by `ev.config.ts`. */
  readonly plugins?: PagePluginOptions;
  /**
   * Static HTML Document output owned by this Page.
   *
   * This is valid only when the Page materializes its own static Document.
   */
  readonly document?: PageFileDocumentConfig;
}

type PageFileRenderingConfig =
  | {
      /** Defaults to CSR when omitted. */
      readonly render?: RenderMode;
      /** Hydration must be omitted unless SSR/SSG is selected explicitly. */
      readonly hydrate?: never;
    }
  | {
      /** Hydration requires explicitly selected server or build-time HTML. */
      readonly render: Exclude<RenderMode, "csr">;
      /** Whether the browser hydrates the generated HTML. */
      readonly hydrate: HydrationMode;
    };

/**
 * Canonical configuration colocated with a `page.*` Page anchor.
 */
export type PageFileConfig = PageFileConfigBase & PageFileRenderingConfig;

export type PageFileConfigPluginCheck<TConfig extends PageFileConfig> =
  TConfig extends { readonly plugins: infer TPlugins }
    ? { readonly plugins: PagePluginOptionsCheck<TPlugins> }
    : unknown;

export interface PageFileDocumentConfig {
  /**
   * Additional relative output files containing the same transformed HTML.
   *
   * Aliases do not create Routes or additional semantic Documents.
   */
  readonly aliases?: readonly string[];
}

export interface ConfigRouteApplication {
  /**
   * Page source root for this explicit SPA route tree. Default: "./src/pages".
   *
   * Both `page` and `component` references resolve inside this directory.
   * This does not change canonical `src/pages` discovery through `routing`.
   */
  pageRoot?: string;
  /** Application-owned Document defaults. */
  document?: ConfigRouteApplicationDocument;
  /** Project-local Application/root layout component. */
  layout?: string;
  /** Required non-empty explicit SPA route tree. */
  routes: [ConfigRoute, ...ConfigRoute[]];
}

export interface ConfigRouteApplicationDocument {
  /** HTML template shared by routes without an override. */
  template?: string;
  /** Default mount selector. */
  mount?: string;
}

export interface ResolvedConfigRouteApplicationDocument {
  template: string;
  mount: string;
}

export interface ResolvedConfigRouteApplication {
  /** Resolved Page source root for this explicit SPA route tree. */
  pageRoot: string;
  document: ResolvedConfigRouteApplicationDocument;
  layout?: string;
  routes: ResolvedConfigRoute[];
}

export interface ConfigRoute {
  /** Absolute, relative, empty, or omitted URL route path. */
  path?: string;
  /** `page.*`-anchored directory id relative to `application.pageRoot`; `.` selects the root. */
  page?: string;
  /**
   * Page component module inside `application.pageRoot`.
   *
   * `@/pages/...` aliases the configured Page root; bare and `./` references
   * are relative to it. This does not affect layout or wrapper resolution.
   */
  component?: string;
  /** Redirect destination. Relative destinations resolve from the parent. */
  redirect?: string;
  /** Ordered React wrapper modules around this route. */
  wrappers?: string[];
  /** Route layout module, or `false` to bypass the Application layout. */
  layout?: string | false;
  /** Nested explicit Route declarations. */
  routes?: ConfigRoute[];
  /**
   * Acknowledges the exact terminal-match semantics already represented by
   * the Core Route. `false` is not representable and is rejected.
   */
  exact?: true;
}

export interface ResolvedConfigRoute {
  path?: string;
  /** Resolved Page source id relative to `application.pageRoot`. */
  page?: string;
  /** Resolved Page module inside `application.pageRoot`. */
  component?: string;
  redirect?: string;
  wrappers?: string[];
  layout?: string | false;
  routes?: ResolvedConfigRoute[];
}

/** Internal discovery metadata retained for a canonical `page.*` Page. */
export interface PageAnchorMetadata {
  pageId: string;
  directory: string;
  entry: string;
  exportName: "default";
  configModule?: string;
}

/** Internal provider metadata carried from discovery into graph analysis. */
export interface PageRouteDiscoveryMetadata {
  /** Canonical positive-anchor Pages. */
  pages?: PageAnchorMetadata[];
}

export interface ResolvedPageRoutingConfig {
  mode: PageRoutingMode;
  basepath?: string;
  lazyRoutes?: boolean;
  html: string;
  mount: string;
  routes: PageRouteNode[];
  rootModule?: string;
  /** Internal provider metadata; it does not activate page-level behavior. */
  metadata?: PageRouteDiscoveryMetadata;
  /** Absolute files that graph analysis and dev watch must track explicitly. */
  dependencies?: string[];
}

/** Server dev options. */
export interface ServerDevConfig {
  /** API server port (dev mode). Default: 3001. */
  port?: number;
  /** Enable HTTPS for the API server. Must provide explicit key/cert payloads or file paths. */
  https?: { key: string; cert: string } | false;
}
