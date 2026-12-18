import type { PageSearchParams } from "@evjs/shared";
import type {
  createRouter,
  ResolveParams,
  RootRoute,
  Route,
} from "@tanstack/react-router";
import type { Register } from "../../index.js";

type EvEmpty = Record<PropertyKey, never>;

export interface PageRouteTypeDefinition {
  id: string;
  path: string;
  module: unknown;
}

export type PageRouteTypeDefinitions<TRoutes> = {
  [K in keyof TRoutes]: PageRouteTypeDefinition;
};

export type CreatePageRouteRegister<
  TRoutes extends PageRouteTypeDefinitions<TRoutes>,
> = {
  pageRoutes: TRoutes;
  router: ReturnType<typeof createRouter<EvPageRouteTree<TRoutes>>>;
};

type RegisteredPageRoute<TRegister> = TRegister extends {
  pageRoutes: infer TRoutes;
}
  ? TRoutes extends PageRouteTypeDefinitions<TRoutes>
    ? TRoutes[keyof TRoutes]
    : never
  : never;

// A string or template index can cover literal paths in a hand-written
// registry. Keep all candidates on that index so broad queries include them.
export type PageRouteIndex<TRegister> = {
  [TRoute in RegisteredPageRoute<TRegister> as TRoute["path"]]: Record<
    never,
    never
  > extends Record<TRoute["path"], unknown>
    ? RegisteredPageRoute<TRegister>
    : TRoute;
};

// Index literal paths once per registry. Keep the union for wider inputs
// such as string, and filter out partial matches on hand-written routes.
type PageRouteDefinitionByPath<TRoutes, TPath extends string> = Extract<
  [TPath] extends [keyof TRoutes] ? TRoutes[TPath] : TRoutes[keyof TRoutes],
  { path: TPath }
>;

type PageRouteModuleByPath<TRoutes, TPath extends string> =
  PageRouteDefinitionByPath<TRoutes, TPath> extends {
    module: infer TModule;
  }
    ? TModule
    : unknown;

export type PageRouteParams<TPath extends string> = ResolveParams<TPath> &
  PageRouteSplatParams<TPath>;

type PageRouteSplatParams<TPath extends string> = TPath extends
  | "$"
  | `${string}/$`
  | `${string}/$/${string}`
  ? { _splat: string }
  : Record<never, never>;

export type RegisteredPageRouteSearch<TRoutes, TPath extends string> =
  PageRouteModuleByPath<TRoutes, TPath> extends {
    validateSearch: (...args: never[]) => infer TSearch;
  }
    ? TSearch extends Record<string, unknown>
      ? TSearch
      : PageSearchParams
    : PageSearchParams;

export type RegisteredPageRouteLoaderData<TRoutes, TPath extends string> =
  PageRouteModuleByPath<TRoutes, TPath> extends {
    loader: (...args: never[]) => infer TLoaderData;
  }
    ? Awaited<TLoaderData>
    : unknown;

// A concrete interface keeps the checker from remapping every route for
// each path used in a hook.
interface RoutesByPath extends PageRouteIndex<Register> {}

export type PageRoutePath = [keyof RoutesByPath] extends [never]
  ? string
  : keyof RoutesByPath & string;
export type PageRouteSearch<TPath extends string> = RegisteredPageRouteSearch<
  RoutesByPath,
  TPath
>;
export type PageRouteLoaderData<TPath extends string> =
  RegisteredPageRouteLoaderData<RoutesByPath, TPath>;

type EvModuleSearchValidator<TModule> = TModule extends {
  validateSearch: infer TValidator;
}
  ? TValidator
  : undefined;

type EvModuleLoader<TModule> = TModule extends { loader: infer TLoader }
  ? TLoader
  : undefined;

type EvRootRoute<TPageRouteTypes = unknown> = RootRoute<
  unknown,
  undefined,
  EvEmpty,
  EvEmpty,
  EvEmpty,
  EvEmpty,
  undefined,
  unknown,
  TPageRouteTypes,
  unknown,
  unknown,
  unknown
>;

type EvPageRoute<TId extends string, TFullPath extends string, TModule> = Route<
  unknown,
  EvRootRoute,
  TFullPath,
  TFullPath,
  TId,
  TId,
  EvModuleSearchValidator<TModule>,
  PageRouteParams<TFullPath>,
  EvEmpty,
  EvEmpty,
  EvEmpty,
  EvEmpty,
  EvModuleLoader<TModule>,
  unknown,
  unknown,
  unknown,
  unknown,
  unknown
>;

type EvRouteDefinitionValue<TRoutes extends PageRouteTypeDefinitions<TRoutes>> =
  TRoutes[keyof TRoutes];

type EvRouteFromDefinition<TDefinition> = TDefinition extends {
  id: infer TId extends string;
  path: infer TPath extends string;
  module: infer TModule;
}
  ? EvPageRoute<TId, TPath, TModule>
  : never;

type EvRoutesByPath<TRoutes extends PageRouteTypeDefinitions<TRoutes>> = {
  [K in keyof TRoutes as TRoutes[K]["path"]]: EvRouteFromDefinition<TRoutes[K]>;
};

type EvPageRouteTypes<TRoutes extends PageRouteTypeDefinitions<TRoutes>> = {
  fullPaths: EvRouteDefinitionValue<TRoutes>["path"];
  to: EvRouteDefinitionValue<TRoutes>["path"];
  id: EvRouteDefinitionValue<TRoutes>["id"];
  fileRoutesByFullPath: EvRoutesByPath<TRoutes>;
  fileRoutesByTo: EvRoutesByPath<TRoutes>;
  fileRoutesById: {
    [K in keyof TRoutes as TRoutes[K]["id"]]: EvRouteFromDefinition<TRoutes[K]>;
  };
};

type EvPageRouteTree<TRoutes extends PageRouteTypeDefinitions<TRoutes>> =
  EvRootRoute<EvPageRouteTypes<TRoutes>>;
