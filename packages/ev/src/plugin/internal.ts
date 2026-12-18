import type {
  EmitApi,
  FrameworkSlot,
  FrameworkSlotName,
  PluginEmitIRContext,
} from "./contracts.js";

/** @internal Build-local factory used to isolate per-Page contribution ids. */
export const pluginEmitIRScopeFactory: unique symbol = Symbol.for(
  "@evjs/ev/plugin-emit-ir-scope-factory",
) as never;

/** @internal */
export interface ScopedPluginEmitIRContext {
  readonly emit: EmitApi;
  slot<K extends FrameworkSlotName>(name: K): FrameworkSlot<K>;
}

/** @internal */
export type InternalPluginEmitIRContext<TBundlerCfg = unknown> =
  PluginEmitIRContext<TBundlerCfg> & {
    readonly [pluginEmitIRScopeFactory]: (
      namespace: string,
    ) => ScopedPluginEmitIRContext;
  };
