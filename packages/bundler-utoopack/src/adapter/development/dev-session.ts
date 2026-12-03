import {
  startUtoopackDevWorker,
  type UtoopackDevSessionHandle,
} from "./dev-worker-client.js";
import type { UtoopackDevWorkerOptions } from "./dev-worker-protocol.js";
import {
  startEmbeddedDev,
  supportsEmbeddedDev,
} from "./embedded-dev-session.js";

export function startUtoopackDevSession(
  options: UtoopackDevWorkerOptions,
): UtoopackDevSessionHandle {
  return supportsEmbeddedDev()
    ? startEmbeddedDev(options)
    : startUtoopackDevWorker(options);
}
