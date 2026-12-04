# Architecture

This file describes the implementation that exists in the repository. The
user-facing explanation lives in
[docs/docs/architecture.md](./docs/docs/architecture.md), and active adapter
gaps live in [ROADMAP.md](./ROADMAP.md).

## System Model

Framework-managed applications normalize authored source into one semantic
graph before bundling:

```txt
ev.config.ts + Page tree + server conventions + typed plugin declarations
  -> ResolvedFrameworkConfig
  -> CoreGraph (Application / Page / Route / Document)
  -> BuildPlan
  -> .ev generated framework IR
  -> BundlerBuildFacts
  -> BuildOutput
  -> ClientRuntime / FrameworkRuntime / DeploymentMetadata
  -> deployment adapter artifacts
```

The semantic inputs are:

- `routing: { mode: "spa" | "mpa" }` enables canonical Page discovery from
  `src/pages/**/page.*`. The containing directory owns the Page scope and
  determines its URL.
- SPA-only `routing.basepath` is a delivery prefix rather than Page identity.
  CoreGraph paths stay application-relative; BuildPlan entries, development
  routing, linked output routes, and deployment fallbacks project the prefix.
- `config.plugins` installs typed plugin factories and supplies each plugin's
  independent Application configuration.
- adjacent `page.config.ts` modules provide static title, named metadata,
  rendering settings, and a Page plugin map keyed by each plugin's canonical
  `id`. Plugins
  derive Route or Document behavior from the normalized Page graph.
- `application.routes` is an explicit SPA-only route tree. It normalizes into
  the same graph and cannot be combined with canonical `routing` discovery.
- `src/apis/**/api.*` and `src/apis/**/http.*` define framework-managed request Routes.
- `src/middlewares/middleware.*` is the explicitly ordered global framework
  middleware composition anchor; other files in `src/middlewares` are ordinary
  modules.
- API method exports use `withMiddlewares(handler, middlewares)` from
  `@evjs/ev/api` to compose one middleware or an ordered non-empty array.
  Shared policies are ordinary modules imported by each method that uses them.
- reachable modules beginning with `"use server";` define server functions.

`routing.mode` changes materialization, not Page identity. SPA normally owns
one Application Document and a browser route tree. MPA owns an independent
Document and client entry per static Page. SSR, SSG, PPR, and RSC requirements
are derived from Page config into the same graph and build plan.

## Ownership Boundaries

| Owner | Responsibility |
| --- | --- |
| `@evjs/ev` | Config resolution, plugin lifecycle, convention discovery, CoreGraph analysis, BuildPlan creation, generated `.ev` IR, output linking, HTML, and deployment helpers. |
| `@evjs/shared` | Shared runtime helpers and the `@evjs/shared/manifest` graph, plan, output, runtime, and deployment contracts. |
| `@evjs/client` | Standalone browser runtime plus the client primitives used behind generated framework entries. |
| `@evjs/server` | Standalone Hono/Fetch runtime plus server functions, request routes, request context, and framework rendering coordination. |
| `@evjs/bundler-utoopack` | Default bundler adapter selected by the CLI. |
| `@evjs/bundler-webpack` | Validation/fallback adapter for RSC and PPR builds. |
| `@evjs/cli` | Command parsing and selection of the default bundler. |
| `@evjs/create-app` | Project scaffolding from repository templates. |
| `@evjs/plugin-qiankun` | Optional qiankun integration through typed plugin configuration and generated contributions. |

Bundler adapters consume `BuildPlan` and return build facts. They own module
graphs, chunks, assets, stats, and HMR; they do not rediscover framework
semantics. Deployment adapters consume `BuildOutput` or its canonical
`DeploymentMetadata` projection; they do not infer routing from bundler stats.

## Repository Source Layout

Public package roots, documented subpaths, and executable entry files are
stable façades. They curate exports or delegate startup; implementation lives
in capability-owned leaf modules. Code inside one domain imports its leaf
modules directly instead of routing through that domain's façade, which keeps
ownership visible and avoids barrel-induced cycles.

| Package | Implementation domains |
| --- | --- |
| `@evjs/ev` | Public authoring domains under `config`, `plugin`, `api`, `middleware`, `route`, `navigation`, `query`, `server-context`, `transport`, and `deployment`; generated compatibility entries under `_internal/generated`; framework build ownership under `_internal/build`. |
| `@evjs/shared` | `assets`, `build`, `http`, `routing`, `rsc`, `runtime`, `serialization`, `server-functions`, and `urls`; control-plane contracts are further divided into `manifest/graph`, `manifest/page`, and `manifest/output`. |
| `@evjs/client` | `standalone`, framework `page` and `shell`, `rsc`, `server-functions`, and client-only shared support. |
| `@evjs/server` | Application assembly, framework rendering, middleware, request context, routes, runtimes, server functions, and server-only shared support. |
| Bundler adapters | Adapter orchestration plus focused `config`, `development`, `execution`, and `output` modules; plugin-facing configuration helpers live outside adapter internals. |
| `@evjs/cli` | Programmatic framework commands, config loading, user commands, and executable program assembly. |
| `@evjs/create-app` | Scaffolding implementation behind the stable package and binary entries. |
| `@evjs/plugin-qiankun` | Plugin-definition and browser-runtime domains behind the package's two public exports. |

Package test suites stay under each package's `tests` root and name the
capability they verify. End-to-end cases stay under `e2e/cases`. Example source
is organized by the Page/API conventions themselves; moving those anchors into
generic implementation folders would change framework behavior rather than
improve repository ownership.

## Public Imports

The `@evjs/ev` root exposes config authoring in Node and a browser-safe HTTP
client facade through its browser export condition. Other responsibilities use
explicit subpaths. The generated application module binds transport at runtime;
it does not import HTTP handlers or generate business types.

| Import | Intended consumer |
| --- | --- |
| `@evjs/ev` | `defineConfig`, `definePageConfig` in Node; `api`, `ApiError`, and HTTP client types in browser builds. |
| `@evjs/ev/config` | Advanced config utilities and resolved config types. |
| `@evjs/ev/plugin` | Plugin declarations, typed setting contracts, hooks, and the read-only framework view. |
| `@evjs/ev/deployment` | Built-in deployment adapters and artifact helpers. |
| `@evjs/ev/api` | HTTP method composition with `withMiddlewares` and the `RouteHandlerFn` type. |
| `@evjs/ev/middleware` | Middleware types and request logging middleware for global and method policies. |
| `@evjs/ev/route`, `/navigation`, `/query` | File-convention Page data, navigation, and query APIs. |
| `@evjs/ev/server-context`, `/transport` | Framework request context and browser-to-server transport APIs. |
| `@evjs/ev/build-tools` | Config loading for downstream tooling. |
| `@evjs/ev/_internal/*` | CLI, bundler adapters, and generated framework code only. |

Standalone applications may use `@evjs/client` and `@evjs/server` directly.
Programmatic `createApp()`, client route trees, and server `createRoute()`
declarations are runtime primitives; framework convention discovery does not
scan them.

Core orders generated API routes by specificity and emits their Allow headers
when it prepares the server entry. The generated entry registers this table
through the server runtime's internal generated-app entry. Handler exports and
middleware are still evaluated and checked when the application loads.

Core discovers the global middleware anchor, and generated entries validate
its export before flattening the chain. The server runtime owns method
composition and dispatch. Global and selected method middleware use one Hono
context. Automatic OPTIONS and unsupported methods run global middleware;
unsupported methods return 405. Programmatic `createRoute()` supports explicit
route middleware arrays, including for OPTIONS, and callable automatic
HEAD/OPTIONS handlers. The supplied middleware array remains mutable.
Explicit HEAD takes precedence over GET; automatic HEAD uses GET's pipeline.

## Internal Build Layout

`packages/ev/src/_internal/build` is grouped by capability instead of build
phase. Its root contains only the curated `index.ts`, the command façade, and
the small shared `types.ts` / `utils.ts` modules.

| Domain | Responsibility |
| --- | --- |
| `analysis`, `discovery`, `conventions` | Parse framework semantics, discover positive anchors, and own filesystem naming rules. |
| `graph`, `plan` | Project discovered semantics into `CoreGraph` and `BuildPlan`; each `index.ts` is a thin façade over implementation and contract modules. |
| `generated-ir`, `typegen` | Materialize `.ev` inputs and authored-source declaration files. |
| `bundler`, `plugins` | Define adapter contracts and orchestrate plugin settings and lifecycle state. |
| `output` | Validate, link, transform, and transactionally publish framework-owned output, including HTML. |
| `config-loading`, `operations`, `dev` | Load observed configuration, coordinate commands, and own development runtime/watch state. |
| `transforms` | Rewrite client and server modules at bundler boundaries. |

Domain implementations import focused leaf modules. They do not import a
domain's broad `index.ts` façade internally; façades exist for stable consumers
and should not become implementation owners.

## Build Flow

```mermaid
sequenceDiagram
  participant CLI as @evjs/cli
  participant EV as @evjs/ev
  participant Plugin as Plugins
  participant Bundler as BundlerAdapter
  participant Shared as @evjs/shared/manifest

  CLI->>EV: load config and select bundler
  EV->>Plugin: configure() and resolve typed Application settings
  EV->>EV: create CoreGraph and resolve Page settings
  EV->>Plugin: emitIR(FrameworkView)
  EV->>EV: derive BuildPlan
  EV->>EV: render complete .ev IR image in memory
  EV->>EV: publish selected .ev IR and generated types
  EV->>Plugin: setup()
  EV->>Plugin: configureBundler()
  EV->>Bundler: build(BuildPlan)
  Bundler-->>EV: fresh BundlerBuildFacts
  EV->>Plugin: beforeBuild()
  EV->>Shared: link BuildOutput
  EV->>Plugin: transformOutput()
  EV->>Plugin: transformHtml()
  EV->>EV: publish canonical output
  EV->>Plugin: afterBuild()
  EV->>Plugin: dispose()
```

Publishing paths—build, prepare, analysis capture, and accepted development
revisions—complete graph and generated-IR planning, then publish the selected
revision before plugin setup. `inspectFrameworkBuild()` is the exception:
it completes planning in memory, runs setup and dispose, and
never publishes `.ev` or generated types. A planning failure never reaches
setup. Development may discard a failed or semantically unchanged candidate
without replacing the active Session; setup runs only while constructing an
accepted replacement.

`transformOutput()` may change asset-group contents and add plugin deployment
metadata, but graph identity, runtime paths, routes, output paths, and owner
relationships remain framework-owned.

`beforeBuild()` runs only after fresh bundler facts exist and immediately
before evjs links/publishes canonical output; it is paired with `afterBuild()`
for successful initial and rebuild output cycles. `prepare`, `inspect`, and
`analyze` do not trigger either hook. Analysis capture passes the production
plan to the adapter and leaves canonical build output intact.

## Generated IR

`ev prepare` materializes `.ev` without invoking a bundler. The directory is a
reviewable intermediate representation containing:

```txt
.ev/
  framework/core-graph.json
  framework/build-plan.json
  entries/
  plugins/
  manifest.json
```

The manifest links generated modules, import edges, slot contributions, and
final entry facades. The generated server entry namespace-imports every
reachable server-function module and registers its named implementations in a
registry owned by that `createApp()` instance; source transforms never mutate
process-global function state. Bundlers compile those concrete entries. `.ev`,
`src/route-types.d.ts`, `src/plugin-types.d.ts`, and `dist` are generated
output and are not application source. The plugin declaration stays under
`src` so normal application TypeScript programs consume its augmentation.
`.ev` is a disposable projection of authored inputs: Core prepares a complete
IR image in memory and publishes it only for the selected build or immutable
development Session. It can be deleted and regenerated directly; recovery
never depends on treating an older `.ev` tree as source state.

## Runtime And Deployment Contracts

`BuildOutput` is the complete in-memory linked result. It is consumed by
plugins and deployment composition but is not serialized wholesale.
Request-time server Functions and API Routes inherit isolated snapshots of the
single self-contained server runtime asset group. Separate renderer and
build-phase entry assets remain keyed by exact `BuildPlan` entry names; the
linker does not infer framework ownership from bundler module-stat paths.

Core serializes the deployment projection to:

```txt
dist/deployment-metadata.json
```

Generated HTML embeds the minimal `ClientRuntime` needed to boot and navigate.
Server-capable dev and deployment bootstraps receive `FrameworkRuntime`, which
contains request-time rendering coordination and RSC reference data.
`DeploymentMetadata` describes public assets, Documents, the server entry, and
deployable route rows.

Built-in adapters under `@evjs/ev/deployment` can additionally emit:

- Node: `deployment.node.json` and `server.mjs`;
- static hosting: `deployment.static.json` and `_redirects`;
- edge: `deployment.edge.json` and, when needed, `worker.mjs`.

## Development Supervision

Normal component, style, and asset edits stay on the bundler HMR/watch path.
A long-lived Supervisor owns framework dependency watching, reserved ports,
signals, and the active development Session. Each Session owns fixed compiler
inputs, plugin hooks, and a bundler controller. Utoopack can adopt a new
framework output snapshot for client-rendered SPA routes when its compiler
configuration and server entry sources are identical. This path requires a
plugin-free application with one `index.html` and no custom dev proxies or
server functions. The framework keeps the last committed HTML in memory. The
public listener uses the adapter's SPA history and API route matchers to serve
that document with its exact byte length while compiler outputs are replaced.
The framework embeds a fresh
marker in the generated browser entry and checks it against the emitted entry
assets while the adapter holds its write queue. Publication updates route
metadata in the API child and then notifies visible documents. Other semantic
changes replace the Session.

The Utoopack client listens on a private loopback port. The Supervisor retains
the public HTTP(S) listener across Session replacement and attaches each ready
upstream with that Session's middleware. Retiring a Session closes its active
HTTP and WebSocket connections. New requests get a temporary 503 until the next
upstream attaches. Visible development documents subscribe to the public
listener's Session ID. They reload when a new Session attaches and release the
event stream in the background. The listener closes when the Supervisor stops or switches to
an adapter or TLS configuration that requires another listener.

Shutdown keeps signal handlers and the process alive while the Supervisor
closes the Session and releases its ports. Repeated SIGTERM waits for the
same cleanup. Only the `ev dev` executable opts in to forced process exit
with code 130 on a second SIGINT; programmatic calls leave that decision to
the host process.

The Supervisor owns the API gateway. It retains the public server port while
API child processes use a private loopback port. A
server rebuild suspends new HTTP requests, gives requests already forwarded up
to 10 seconds to drain, disconnects any remaining exchanges, and replaces the
child before admitting queued requests after readiness. Request bodies are
streamed once, and interrupted requests are never replayed. Failed startup
releases waiting requests with a diagnostic 503.
HTTPS is preserved on both sides of the gateway so request URLs retain the
public scheme and Host. During Session replacement, the gateway returns 503 for
new requests while the old Session drains active API work and closes. The next
Session reuses the listener if it still serves an API with the same TLS settings.

The Utoopack adapter selects one native owner before loading the addon.
Pack runtimes supporting embedded fatal error reporting and natural Session
shutdown run directly in the framework host. The host calls the publication
callbacks and function-valued proxy rewrites directly. Older releases keep one
native-owner Worker for the lifetime of `ev dev`. The selected realm owns the
process-global loader scheduler and all native Projects. On Pack versions with
awaited project-wide build publication, a full-stack Session uses one Project
for client HMR and server output. Pack
holds its write queue until the framework publishes both outputs and the API
is ready. Each batch identifies which targets changed. Client-only edits
refresh HTML and assets without restarting the API.

Earlier Pack versions, and mixed Sessions whose first compilation fails before
publication, use a client HMR Project and a server Project with separate cache
locks and private auxiliary output. Only the server Project writes canonical
server assets on this path. It subscribes to endpoint changes,
awaits endpoint writes and complete stats, and waits for the host to finish
publication and API readiness before writing the next batch. The first
batch publishes even with compile diagnostics so client pages remain available;
later failing batches keep the last valid server output. Individual Sessions
fully release their Projects, HTTP server, subscriptions, and cache locks.
On the Worker path the host exchanges cloneable commands and retains callbacks
that cannot cross the Worker boundary, such as function-valued proxy rewrites.
The owner awaits the embedded dev server's close handle before acknowledging
Session shutdown. Unexpected exits, scheduler failures, and
shutdown timeouts poison the owner and prevent an overlapping replacement.
Production build and development ownership cannot be mixed in one process;
development also rejects a host-preloaded Utoopack binding before selecting
its owner.

Framework watchers cover opaque config/plugin inputs, semantic analysis
dependencies, and Page/API topology. They compare file content and stable
directory topology, ignore generated output, and fall back from native events
to polling when necessary. A real input change starts side-effect-free
preparation: Core reloads inputs, analyzes the graph, creates a BuildPlan and
generated IR image without writing them, and computes a stable semantic
fingerprint that excludes volatile fields such as `buildId`.

If the fingerprint is unchanged, the active Session remains in place. If it
changes outside that SPA update path, the Supervisor closes the old Session completely, publishes the
candidate generated image, and starts a new Session. Preparation failure keeps
the old Session active and is retried only after another real input change.
Once replacement begins, failure is fail-stop because the old Session has
already released its resources; the next `ev dev` reconstructs `.ev` directly
from authored inputs. Requested dev-port changes are not applied to a running
Supervisor and still require a manual restart.

## Programmatic Preparation

`prepareFrameworkBuild()` is the supported pre-bundler API for tooling. It
loads and resolves config, analyzes the graph and generated contributions,
publishes the successful framework revision, then runs plugin setup. It reports
diagnostics and returns resolved config, file dependencies, plugin watch files,
and `dispose()`. It does not run a bundler or emit deployment artifacts.
