# @evjs/bundler-utoopack

The default utoopack (`@utoo/pack`) bundler adapter for the evjs framework.

This package exports `utoopackAdapter`, which implements the `BundlerAdapter`
interface for `ev build` and `ev dev`.

The adapter requires `@utoo/pack` 1.6.6 or newer. Plugin-contributed browser
module references also check the loaded native binding's capability at runtime.

The adapter integrates with Utoopack's programmatic API, compiles the concrete
entries in `BuildPlan`, and returns build facts for framework output linking.
Its declared capabilities are the authoritative boundary: conventional
server-rendered Page entries are supported, while plans that require RSC or
PPR fail during framework preflight.

## Development Native Ownership

Development selects one owner for the native binding and loader scheduler.
When Pack advertises embedded fatal error delivery and native Session close,
the framework host owns the Projects. Build publications and function-valued
proxy rewrites run directly, with ordinary promises providing backpressure.
A matching native binding is required. Older versions run in one long-lived
Worker and use acknowledged messages for publication and proxy callbacks.

Pack runtimes advertising `devServerBuildPublicationVersion: 1` serve and
publish a healthy full-stack Session from one Project. Older versions use
separate Projects. A first compilation diagnostic also uses the separate
Projects so working pages can load while a server error is corrected.

Session replacement awaits the embedded dev server's close handle and the
server Project's shutdown inside the owner. On older releases the Worker then
remains idle for the next immutable Session. Owner startup failures, loader
scheduler failures, unexpected exits, and shutdown timeouts are fail-stop; the
host never creates a second native owner in the same process. Startup also
rejects a host that has already loaded Utoopack's native binding, because that
would recreate cross-environment native ownership.

## Usage

This adapter is enabled by default in evjs. You do not need to configure it manually unless you are overriding another bundler.

If you need to explicitly configure it:

```ts
import { defineConfig } from "@evjs/ev";
import { utoopackAdapter } from "@evjs/bundler-utoopack";

export default defineConfig({
  bundler: utoopackAdapter,
});
```

## Plugin Helper

The `utoopack()` helper wraps your plugin hooks for type-safe configuration mutation:

```ts
import { merge, utoopack } from "@evjs/bundler-utoopack";
import { defineConfig } from "@evjs/ev";
import { definePlugin } from "@evjs/ev/plugin";

const myUtoopackPlugin = definePlugin({
  id: "my-utoopack-plugin",
  setup() {
    return {
      configureBundler: utoopack((config) => {
        // config is typed as ConfigComplete from @utoo/pack
        merge(config, {
          define: {
            __MY_VAR__: JSON.stringify("value"),
          },
        });
      }),
    };
  },
});

export default defineConfig({
  plugins: [myUtoopackPlugin()],
});
```
