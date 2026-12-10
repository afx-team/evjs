/**
 * Internal pure-JS client transport and HTTP API helpers for framework-generated modules.
 */

export {
  createServerReference,
  initTransportFromRuntime,
} from "../server-functions/transport-runtime.js";
export type { ApiRuntimeScope } from "./framework-runtime.js";
export {
  createFrameworkApiClient,
  readApplicationTransport,
} from "./framework-runtime.js";
