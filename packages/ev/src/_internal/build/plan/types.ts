import type {
  RuntimePlan,
  ServerBuildPlan,
  ServerMiddlewareNode,
} from "@evjs/shared/manifest";
import type { DiscoveredServerRouteNode } from "../discovery/server-routes.js";

export interface BuildPlanConfig {
  resolve?: { alias?: Record<string, string> };
  externals?: Record<string, string>;
  routing?: {
    mode: "spa" | "mpa";
    basepath?: string;
    lazyRoutes?: boolean;
  };
  transport?: {
    baseUrl?: string;
  };
  output: {
    client: string;
    server: string;
  };
  server: {
    routes?: DiscoveredServerRouteNode[];
    conventions?: {
      globalMiddlewares: ServerMiddlewareNode[];
    };
    basepath: string;
    runtime: {
      fn: string;
      ppr?: string;
      rsc?: string;
    };
    resolve?: ServerBuildPlan["resolve"];
    externals?: ServerBuildPlan["externals"];
  };
}

export interface CreateBuildPlanOptions {
  mode?: "development" | "production";
  buildId?: string;
  distDir?: string;
  publicPath?: RuntimePlan["publicPath"];
  /** Page ids whose SPA route module must stay eagerly imported even when `routing.lazyRoutes` is enabled. */
  eagerPageIds?: ReadonlySet<string> | readonly string[];
  autoLazyPageIds?: readonly string[];
}
