/**
 * Plugin-overridable HTTP API transport resolver seam.
 *
 * Plugins (such as deployment adapters) alias `@evjs/ev/_internal/client/api-transport`
 * to a module that exports only `resolveApiTransport`. Keep non-overridable
 * server-function runtime exports on `@evjs/ev/_internal/client/server-functions`.
 */
export { readApplicationTransport as resolveApiTransport } from "@evjs/client/internal/http-api";
