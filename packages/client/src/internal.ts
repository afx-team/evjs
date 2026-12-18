/**
 * Framework-only client runtime APIs used by evjs generated entries.
 *
 * Application code should import page hooks, navigation, and transport helpers
 * from `@evjs/client` instead.
 */

export { startPagesApp } from "./framework/page/page-bootstrap.js";
export type { PageProviderProps } from "./framework/page/page-context.js";
export { PageProvider } from "./framework/page/page-context.js";
export type {
  CreatePagesAppOptions,
  PageDefinition,
  PageModule,
  PagesApp,
  PagesAppHistoryDescriptor,
  PagesAppHistoryInput,
  PagesAppRuntimeOptions,
  RootLayoutModule,
} from "./framework/page/page-route.js";
export { createPagesApp } from "./framework/page/page-route.js";
export type {
  CreatePageRouteRegister,
  PageRouteIndex,
  PageRouteParams,
  PageRouteTypeDefinition,
  PageRouteTypeDefinitions,
  RegisteredPageRouteLoaderData,
  RegisteredPageRouteSearch,
} from "./framework/page/route-types.js";
export type {
  AppContext,
  AppModule,
  ReactPageMountOptions,
  ReactPageRouteContext,
  ReactPageRuntimeOptions,
} from "./rsc/react.js";
export {
  createReactPageModule,
  mountReactPage,
} from "./rsc/react.js";
export {
  callServer,
  createServerReference,
  getFnId,
  getFnName,
  initTransportFromRuntime,
} from "./server-functions/transport-runtime.js";
