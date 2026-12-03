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

// Older supported Pack releases expose only onClientBuild.
export interface UtoopackProjectBuildContext
  extends DevServerClientBuildContext {
  revision: number;
  changedTargets: ("client" | "server")[];
}
type ProjectServerOptions = StartServerOptions & {
  onFatalError?(error: Error): void;
  onBuild?(context: UtoopackProjectBuildContext): Promise<void>;
};

type UtoopackBuildRuntime = Pick<typeof import("@utoo/pack"), "build"> & {
  moduleReferencesVersion?: number;
};
export type UtoopackDevRuntime = {
  moduleReferencesVersion?: number;
  devServerBuildPublicationVersion?: number;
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
  serverOptions: ProjectServerOptions,
): Promise<Pick<DevServerHandle, "close">> {
  assertUtoopackModuleReferenceSupport(runtime, config);
  return runtime
    .serve({ config }, projectPath, undefined, {
      ...serverOptions,
      handleSignals: false,
      returnHandle: true,
    })
    .then((handle) => {
      if (typeof handle?.close !== "function") {
        throw new Error(
          "[evjs] @utoo/pack serve() did not return a closable development server. Check that the installed Pack supports returnHandle.",
        );
      }
      return handle;
    });
}

/** A failed first server compilation falls back to isolated Projects so the
 * client can serve diagnostics and keep watching its healthy pages. Pack closes
 * the failed Project before rejecting. Host and cleanup errors remain fatal. */
export async function tryRunUtoopackMixedProject(
  runtime: UtoopackDevRuntime,
  config: ConfigComplete,
  projectPath: string,
  serverOptions: StartServerOptions,
  publish: (context: UtoopackProjectBuildContext) => Promise<void>,
): Promise<Pick<DevServerHandle, "close"> | undefined> {
  if (!config.server?.entry || runtime.devServerBuildPublicationVersion !== 1) {
    return undefined;
  }
  let publicationStarted = false;
  try {
    return await runUtoopackDevServer(runtime, config, projectPath, {
      ...serverOptions,
      onBuild(context) {
        publicationStarted = true;
        return publish(context);
      },
    });
  } catch (error) {
    if (
      !publicationStarted &&
      error instanceof Error &&
      error.name === "ModuleBuildError"
    ) {
      return undefined;
    }
    throw error;
  }
}
