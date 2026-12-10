import {
  startEmbeddedDev,
  supportsEmbeddedDev,
  type UtoopackDevSessionHandle,
  type UtoopackDevWorkerOptions,
} from "./embedded-dev-session.js";

export type {
  DevBuildPublication,
  UtoopackDevSessionHandle,
  UtoopackDevSessionReadyContext,
  UtoopackDevWorkerOptions,
} from "./embedded-dev-session.js";

export function startUtoopackDevSession(
  options: UtoopackDevWorkerOptions,
): UtoopackDevSessionHandle {
  if (!supportsEmbeddedDev()) {
    throw new Error(
      "[evjs] @evjs/bundler-utoopack requires @utoo/pack >= 1.6.13 with native embedded dev session support.",
    );
  }
  return startEmbeddedDev(options);
}
