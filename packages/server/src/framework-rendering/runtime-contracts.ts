import type { PageMetadata, ServerDocumentShell } from "@evjs/shared/manifest";

export interface FrameworkRuntime {
  version: 1;
  buildId: string;
  publicPath: string;
  runtime: {
    server: FrameworkRuntimeServer;
    transport?: FrameworkRuntimeTransport;
  };
  routing: FrameworkRuntimeRouting;
  server: FrameworkServerRuntime;
  rsc?: FrameworkRscRuntime;
}

export interface FrameworkRuntimeServer {
  basepath: string;
  fn: string;
  ppr?: string;
  rsc?: string;
}

export interface FrameworkRuntimeTransport {
  baseUrl?: string;
}

export interface FrameworkAssetGroup {
  js: string[];
  css: string[];
}

export interface FrameworkPageRuntime {
  assets: FrameworkAssetGroup;
  document?: ServerDocumentShell;
  metadata?: PageMetadata;
  render: "csr" | "ssr" | "ssg";
  rendering: {
    component: "client" | "server" | "rsc";
    html: "client" | "server" | "static" | "partial";
    prerender?: "full" | "partial";
    streaming: boolean;
    hydrate: "none" | "load";
  };
  path?: string;
  routeId?: string;
  componentModel?: "client" | "rsc";
  mount?: string;
  ppr?: FrameworkPprPageRuntime;
}

export interface FrameworkPprPageRuntime {
  delivery: "merge" | "stream";
  shell: FrameworkAssetGroup;
  regions: Record<string, FrameworkPprRegionRuntime>;
}

export interface FrameworkPprRegionRuntime {
  id: string;
  assets: FrameworkAssetGroup;
  cache?: "no-store" | { revalidate: number };
}

export type PprCachePolicy = NonNullable<FrameworkPprRegionRuntime["cache"]>;

export interface FrameworkRouteRuntime {
  id: string;
  path: string;
  pageId?: string;
}

export type FrameworkRuntimeRouting =
  | {
      kind: "spa";
      pages: Record<string, FrameworkPageRuntime>;
      routes: FrameworkRouteRuntime[];
    }
  | {
      kind: "mpa";
      pages: Record<string, FrameworkPageRuntime>;
    };

export interface FrameworkServerRuntime {
  renderers?: Record<string, FrameworkServerRenderer>;
}

export interface FrameworkServerRenderer {
  kind: FrameworkServerRendererKind;
  owner?: FrameworkRuntimeOwner;
  assets: FrameworkAssetGroup;
}

export type FrameworkServerRendererKind =
  | "page-server"
  | "rsc-page"
  | "ppr-shell"
  | "ppr-region";

export interface FrameworkRuntimeOwner {
  pageId?: string;
  routeId?: string;
  regionId?: string;
}

export interface FrameworkRscRuntime {
  pages?: Record<string, FrameworkRscPageRuntime>;
  clientReferenceManifest?: Record<string, unknown>;
}

export interface FrameworkRscPageRuntime {
  renderer: string;
  assets: FrameworkAssetGroup;
  routeId?: string;
}

export interface FrameworkServerOptions {
  runtime: FrameworkRuntime;
  render?: ServerRenderHandler | ServerRenderCoordinator;
  rsc?: RscFlightHandler | RscCoordinator;
  ppr?: PprRuntimeOptions;
  allowPageRenderRequest?: (
    request: Request,
  ) => boolean | Response | Promise<boolean | Response>;
}

export interface PprRuntimeOptions {
  /**
   * Maximum entries retained by the built-in in-memory region cache.
   * Defaults to 256 and does not apply to a custom regionCache.
   */
  maxRegionCacheEntries?: number;
  regionCache?: PprRegionCache;
  staleWhileRevalidate?: number;
}

export interface ServerRenderContext {
  request: Request;
  runtime: FrameworkRuntime;
  pageUrl?: string;
  route?: FrameworkRouteRuntime;
  page?: FrameworkPageRuntime;
  pageId?: string;
  regionId?: string;
}

export interface ServerRenderCoordinator {
  match?(
    ctx: ServerRenderContext,
  ): ServerRenderContext | undefined | Promise<ServerRenderContext | undefined>;
  render(
    ctx: ServerRenderContext,
  ): ServerRenderResult | Promise<ServerRenderResult>;
}

export type ServerRenderResult =
  | Response
  | string
  | {
      html: string;
      status?: number;
      headers?: HeadersInit;
    };

export type ServerRenderHandler = (
  ctx: ServerRenderContext,
) => ServerRenderResult | Promise<ServerRenderResult>;

export type ServerRendererModule = Record<string, unknown>;

export interface ServerRendererRegistryEntry {
  kind: FrameworkServerRendererKind;
  owner?: FrameworkRuntimeOwner;
  load(): Promise<ServerRendererModule>;
}

export type ServerRendererRegistry = Record<
  string,
  ServerRendererRegistryEntry
>;

export interface ModuleRenderCoordinatorOptions {
  renderers: ServerRendererRegistry;
  renderModule?: ServerModuleRenderHandler;
  fallback?: ServerRenderHandler | ServerRenderCoordinator;
}

export type ServerModuleRenderHandler = (
  module: ServerRendererModule,
  ctx: ServerRenderContext,
  renderer: {
    name: string;
    entry: ServerRendererRegistryEntry;
  },
) => ServerRenderResult | undefined | Promise<ServerRenderResult | undefined>;

export type FrameworkServerModuleLoader = (
  asset: string,
  renderer: FrameworkServerRenderer,
) => Promise<ServerRendererModule>;

export interface FrameworkRenderCoordinatorOptions {
  runtime: FrameworkRuntime;
  loadModule: FrameworkServerModuleLoader;
  renderModule?: ServerModuleRenderHandler;
  fallback?: ServerRenderHandler | ServerRenderCoordinator;
}

export interface RscFlightContext {
  request: Request;
  runtime: FrameworkRuntime;
  pageUrl?: string;
  pageId?: string;
  page?: FrameworkPageRuntime;
  rscPage?: FrameworkRscPageRuntime;
  renderer?: FrameworkServerRenderer;
}

export type RscFlightHandler = (
  ctx: RscFlightContext,
) => Response | Promise<Response>;

export interface RscCoordinator {
  match?(ctx: RscFlightContext): boolean | Promise<boolean>;
  renderFlight(ctx: RscFlightContext): Response | Promise<Response>;
}

export interface PprRegionCacheEntry {
  expiresAt: number;
  staleUntil?: number;
  status: number;
  statusText: string;
  headers: [string, string][];
  body: ArrayBuffer;
}

export interface PprRegionCache {
  get(
    key: string,
  ): PprRegionCacheEntry | undefined | Promise<PprRegionCacheEntry | undefined>;
  set(key: string, entry: PprRegionCacheEntry): void | Promise<void>;
  delete?(key: string): void | Promise<void>;
}
