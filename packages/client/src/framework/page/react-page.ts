/**
 * Router-free React page runtime used by framework-generated MPA entries.
 */

import {
  type AppModule,
  createReactPageModule,
  mountDirectReactPage,
  type ReactPageRuntimeOptions,
} from "../../rsc/react.js";

export type {
  AppContext,
  AppModule,
  ReactPageMountOptions,
  ReactPageRouteContext,
  ReactPageRuntimeOptions,
} from "../../rsc/react.js";
export {
  createReactPageModule,
  mountReactPage,
} from "../../rsc/react.js";

type GeneratedReactPageEntryOptions = Omit<
  ReactPageRuntimeOptions,
  "component"
> & { pageId?: string; buildId?: string };

export function createGeneratedReactPageEntry(
  component: ReactPageRuntimeOptions["component"],
  options: GeneratedReactPageEntryOptions,
  _importMetaHref?: string,
): AppModule {
  const { pageId: _pageId, buildId: _buildId, ...pageOptions } = options;
  const mod = createReactPageModule({
    component,
    hydrate: pageOptions.hydrate,
    render: pageOptions.render,
    route: pageOptions.route,
    props: pageOptions.props,
  });
  mountDirectReactPage(mod, pageOptions);
  return mod;
}
