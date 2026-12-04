# Local Development

Start the application with:

```bash
ev dev
```

The command reads `ev.config.ts`, discovers the application, and prints the
URLs you can open.

## Development services

evjs separates browser development from server capabilities:

| Service | Default port | Handles |
| --- | --- | --- |
| Client dev server | `3000` | HTML, browser modules, assets, and HMR |
| Server dev runtime | `3001` | Server functions, API routes, SSR, PPR, and RSC |

Browser requests to framework-owned server paths are proxied automatically, so
the application normally uses one browser origin during development.

```mermaid
flowchart LR
  Browser["Browser"] --> Client["Client dev server"]
  Client -->|"pages, assets, HMR"| Browser
  Client -->|"server requests"| Server["Server dev runtime"]
  Server --> Functions["Server functions"]
  Server --> Routes["API routes"]
  Server --> Rendering["Request-time rendering"]
```

If a preferred port is occupied, evjs selects an available client/server pair
and reports the actual URLs. Only one output-changing evjs command can run for
the same project directory at a time. If you run `ev dev` again in that
directory, the command reports the existing server's local URL once available.
Check the original terminal for startup status or page and plugin URLs. To
restart, stop the original process first. To run two instances side by side,
use separate project directories, such as two Git worktrees.

## Configure ports

```ts title="ev.config.ts"
import { defineConfig } from "@evjs/ev";

export default defineConfig({
  logging: {
    browserToTerminal: "error",  // Browser errors -> terminal (default)
  },
  dev: {
    port: 4000,
  },
  server: {
    dev: {
      port: 4001,
    },
  },
});
```

Ports are preferences. evjs can move to another pair when either is
unavailable. Restart `ev dev` after changing a requested port.

Startup output includes a localhost URL and, when available, a network URL.
Remember that `localhost` and `127.0.0.1` are different browser origins for
cookies, storage, and service workers.

## Configure a backend proxy

Add `dev.proxy` when application requests should reach a separate backend:

```ts title="ev.config.ts"
export default defineConfig({
  dev: {
    proxy: [
      {
        context: ["/backend"],
        target: "http://localhost:8080",
        pathRewrite: {
          "^/backend": "",
        },
        changeOrigin: true,
        secure: true,
      },
    ],
  },
});
```

Each rule requires:

- a non-empty `context` list of pathname patterns beginning with `/`;
- an absolute HTTP(S) `target`;
- optional `pathRewrite`, `changeOrigin`, and `secure` behavior.

Custom rules run before evjs routes its own server requests. `/api` has no
special meaning by itself: it reaches a server only when an `api.*` route or a
proxy rule claims it.

## Use HTTPS

Enable automatic client HTTPS when the selected bundler supports it:

```ts
export default defineConfig({
  dev: {
    https: true,
  },
});
```

For explicit certificates:

```ts
export default defineConfig({
  dev: {
    https: {
      key: "./certs/local-key.pem",
      cert: "./certs/local-cert.pem",
    },
  },
  server: {
    dev: {
      https: {
        key: "./certs/local-key.pem",
        cert: "./certs/local-cert.pem",
      },
    },
  },
});
```

The default Utoopack adapter accepts boolean client HTTPS. Use the Webpack
adapter when the client server needs an explicit certificate. The server dev
runtime always requires a key/certificate pair rather than `true`.

Include every hostname you open, such as `localhost` and `127.0.0.1`, in the
certificate's subject alternative names.

## Automatic updates

- Component, style, and asset edits use the bundler's normal HMR path.
- Adding, removing, or moving pages and API routes refreshes the application
  structure.
- Changes to `ev.config.ts`, page configuration, and plugin inputs restart the
  active development environment when their behavior changes.
- Generated `.ev`, `dist`, and type-declaration output is ignored as a source
  of changes.

With Utoopack, adding, moving, or removing a client-rendered SPA page can keep
the running compiler and API process. This applies to projects that use a single
`index.html` shell and no plugins, custom dev proxy rules, or server functions,
provided the server routes and compiler settings stay the same.
If the compiler cannot confirm the new route table within 10 seconds, evjs
restarts the session. Once the compiler confirms the table, the API gateway
queues new HTTP requests and WebSocket handshakes while evjs publishes it.
Existing streams continue. If publication takes more than 10 seconds, queued
and arriving requests receive a 503 with a timeout message. Forwarding resumes
when the route table is ready or a new session takes over. Visible pages
reload once the browser build and API process have the new route table.

Other semantic changes keep the browser address while the development session
restarts. The API address also stays bound when both sessions serve an API
with the same HTTPS settings. Requests during the switch can briefly return
503. Visible pages automatically reload once the new session is ready, then
receive normal HMR updates. A background tab checks the session when you return
to it.

When an ordinary source edit restarts the server process, its public address
stays available. Requests already being served have up to 10 seconds to finish;
remaining requests and streams are disconnected so long-lived connections do
not block the update. New server requests wait until the replacement is ready,
including requests sent directly to the server origin. Request bodies are
forwarded once and interrupted requests are never replayed. If the new server
fails to start, waiting requests receive a diagnostic 503 response; fix the
error and save again.

If a temporary configuration or route error occurs while changing framework
inputs, the last valid application can continue serving. Fix the error and
save again. A failure after replacement has started stops the run; restart
`ev dev` after correcting it.

## Interactive shortcuts

Plugins may contribute terminal shortcuts. They are enabled by default in an
interactive terminal and disabled automatically in CI or non-TTY processes.

Disable them in configuration:

```ts
export default defineConfig({
  dev: {
    cliShortcuts: false,
  },
});
```

Or disable them for one run:

```bash
ev dev --no-shortcuts
```

evjs core does not reserve shortcut keys; installed plugins define the keys
they use. Plugin authors can find the authoring contract in
[Plugin Hooks](./plugin-hooks).

## Browser logs in the terminal

The Utoopack development server forwards browser errors to the terminal by
default. Configure the Next.js-compatible forwarding level in `ev.config.ts`:

```ts
export default defineConfig({
  logging: {
    browserToTerminal: "warn",
  },
});
```

Use `"error"` for errors only (the default), `"warn"` for warnings and errors,
`true` for all standard console levels, or `false` to disable forwarding.
Forwarded lines use a `[browser]` prefix and include source-mapped application
locations when available. This is development-only and is not a production log
collector. The Webpack adapter does not currently implement this option.

## Test server paths directly

The default server runtime prefix is `/__evjs`. Server-function, PPR, and RSC
paths are created only when the application uses those capabilities. The
prefix is not a catch-all server namespace, so unrelated client routes remain
available.

API route URLs come directly from `src/apis`; for example:

```text
src/apis/health/api.ts               -> /health
src/apis/users/$userId/api.ts        -> /users/:userId
```

Use the browser origin printed by `ev dev` when testing through the normal
proxy. Use the server runtime origin only when you intentionally need to
inspect that boundary directly.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| The expected port changed | Read the resolved URLs in startup output; another process owns the preferred pair. |
| A browser route under `/api` opens the SPA | No API route or proxy rule claims that path. |
| A config port change has no effect | Restart `ev dev`. |
| Cookies differ between two local URLs | Use one hostname consistently. |
| A new route is rejected | Run `ev inspect` and fix duplicate, malformed, or conflicting paths. |
| Server calls target the wrong origin | Check `transport.baseUrl` and proxy configuration. |

For every configuration field, see [Configuration](./config). For production
behavior, continue with [Build](./build).
