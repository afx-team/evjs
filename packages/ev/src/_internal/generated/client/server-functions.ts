/**
 * Dedicated client runtime entry for generated `"use server"` stubs and
 * server-function transport bootstrap.
 *
 * Kept separate from `@evjs/ev/_internal/client/api-transport`, which plugins
 * may alias to override `resolveApiTransport` for HTTP API clients.
 */
export {
  createServerReference,
  initTransportFromRuntime,
} from "@evjs/client/internal/http-api";
