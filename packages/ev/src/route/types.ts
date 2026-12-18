import type {
  PageRouteIndex,
  RegisteredPageRouteLoaderData,
  RegisteredPageRouteSearch,
} from "@evjs/client/internal";
import type { Register } from "./index.js";

export type {
  CreatePageRouteRegister,
  PageRouteParams,
  PageRouteTypeDefinition,
  PageRouteTypeDefinitions,
} from "@evjs/client/internal";

// Materialize this application's index independently of the standalone client.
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
