/**
 * Keep project-relative inputs anchored to the application while allowing
 * Utoopack to discover the enclosing workspace root for hoisted dependencies.
 */
import type {
  ConfigComplete,
  DevServerClientBuildContext,
  DevServerHandle,
  StartServerOptions,
} from "@utoo/pack";
import { assertUtoopackModuleReferenceSupport } from "../config/module-references.js";

export type UtoopackClientBuildContext = DevServerClientBuildContext;

type UtoopackBuildRuntime = Pick<typeof import("@utoo/pack"), "build"> & {
  moduleReferencesVersion?: number;
};
type UtoopackDevRuntime = {
  moduleReferencesVersion?: number;
  serve(
    options: { config: ConfigComplete },
    projectPath: string,
    rootPath: undefined,
    serverOptions: StartServerOptions & { returnHandle: true },
  ): Promise<Pick<DevServerHandle, "close">>;
};

export function runUtoopackBuild(
  runtime: UtoopackBuildRuntime,
  config: ConfigComplete,
  projectPath: string,
): Promise<void> {
  assertUtoopackModuleReferenceSupport(runtime, config);
  return runtime.build({ config }, projectPath);
}

export function runUtoopackDevServer(
  runtime: UtoopackDevRuntime,
  config: ConfigComplete,
  projectPath: string,
  serverOptions: StartServerOptions,
): Promise<Pick<DevServerHandle, "close">> {
  assertUtoopackModuleReferenceSupport(runtime, config);
  return runtime.serve({ config }, projectPath, undefined, {
    ...serverOptions,
    handleSignals: false,
    returnHandle: true,
  });
}
