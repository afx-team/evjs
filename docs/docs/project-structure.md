# Project Structure

This page is the source of truth for evjs application file conventions. It
also shows a practical way to organize code that the framework does not
discover automatically.

## Recommended structure

```text
my-evjs-app/
├── ev.config.ts                     # application-wide framework choices
├── index.html                       # shared HTML template
├── package.json
├── public/                          # copied static files
├── tsconfig.json                    # TypeScript settings for the app
└── src/
    ├── pages/
    │   ├── page.tsx                 # /
    │   ├── page.config.ts           # metadata/rendering for /
    │   ├── layout.tsx               # root layout
    │   ├── about/
    │   │   └── page.tsx             # /about
    │   └── users/
    │       ├── page.tsx             # /users
    │       ├── components/          # code owned by /users
    │       └── $userId/
    │           ├── page.tsx         # /users/:userId
    │           └── get-user.server.ts
    ├── apis/
    │   ├── middleware.ts            # middleware for all API routes
    │   └── health/
    │       └── api.ts               # /health
    ├── middlewares/
    │   ├── middleware.ts            # ordered global middleware
    │   └── authentication.ts
    ├── components/                  # shared UI
    ├── features/                    # shared business features
    ├── hooks/
    └── lib/
```

The directories outside the recognized conventions are recommendations, not
framework requirements. Use the organization that matches your product.

## Where code belongs

A `page.*`, `api.*`, or `http.*` file makes a directory public:

- `page.*` publishes a page and client route;
- `api.*` or `http.*` publishes a server request route.

Everything else is ordinary source unless another documented convention names
it. This means a page can safely own components, hooks, models, tests, styles,
assets, and server functions in the same directory.

```text
src/pages/orders/$orderId/
├── page.tsx                         # page and route
├── page.config.ts                  # static page choices
├── index.ts                        # ordinary private module
├── model.ts
├── get-order.server.ts
├── components/
│   └── Summary.tsx
└── __tests__/
    └── page.test.tsx
```

A descendant directory with its own `page.*` starts another page. An `_`
prefix is not required. Here “private” describes route discovery and
ownership, not access control.

## Convention matrix

Paths are relative to the project root unless stated otherwise.

| Path or declaration | Meaning | Important rules |
| --- | --- | --- |
| `ev.config.ts` | Application configuration | Import `defineConfig` from `@evjs/ev`. |
| `conventions: false` | Disables page, API route, and middleware discovery together | Only for applications that manage routing and runtimes themselves; cannot be combined with `routing`. |
| `routing.mode` | Enables file-based page discovery and chooses `"spa"` or `"mpa"` | The page root is always `src/pages`. |
| `src/pages/**/page.{ts,tsx,js,jsx}` | Page and client route | Exactly one variant per route directory. Default-export the React component. |
| `<page>/page.config.{ts,js}` | Optional static page configuration | Exactly one variant beside a `page.*` file. Prefer `definePageConfig()` and TypeScript. |
| `src/pages/**/$param/` | Dynamic route segment | Produces `:param`; SPA only. |
| `src/pages/**/$...splat/` | Catch-all route segment | Only at the end of an SPA route. Typed links take a string in `params._splat`. |
| `src/pages/**/(group)/` | Pathless group | Organizes source without changing the URL. |
| `src/pages/**/layout.*` | Layout for descendant pages | Composes in SPA and MPA. |
| `src/pages/**/error.*`, `not-found.*` | Router error and not-found boundaries | SPA only. |
| Other files inside a page directory | Page-owned source | Do not create routes, including `index.*`. |
| `<page>/index.html` | HTML template for one MPA page | Does not create a page or client entry. |
| `index.html` or `routing.html` | Shared application HTML template | `index.html` is the default. |
| Imported module starting with `"use server";` | Server-function module | Named callable exports only; no required directory. |
| `src/apis/**/{api,http}.{ts,tsx,js,jsx}` | Public HTTP route | Exactly one anchor per directory. `api.*` exports uppercase handlers; `http.*` exports named `http.get/post/...` bindings or `{ method, path?, handler }` operations. Compose policies with `withMiddlewares(handler, middlewares)`. |
| Other files inside an API route directory | Route-owned source | Helpers and `index.*` do not create endpoints. |
| `src/middlewares/middleware.*` | Global middleware composition | Default-export one middleware or an explicitly ordered non-empty list. Computed global chains may resolve to `[]` when disabled. |
| Other files in `src/middlewares` | Middleware implementation modules | Imported explicitly; filenames do not define order. |
| `public/**` | Static files | Copied to browser output according to output configuration. |
| `.ev/**`, `dist/**`, `src/route-types.d.ts`, `src/plugin-types.d.ts` | Generated output | Ignore and never edit or scaffold these files. |

### Page configuration

Keep static behavior beside its page:

```ts title="src/pages/orders/page.config.ts"
import { definePageConfig } from "@evjs/ev";

export default definePageConfig({
  title: "Orders",
  meta: {
    description: "Review and manage customer orders.",
  },
  render: "csr",
  plugins: {
    analytics: {
      channel: "orders",
    },
  },
});
```

Core fields are `title`, `meta`, `render`, `hydrate`, `prerender`, `rsc`, and
static `document` options. The `plugins` map contains page values for installed
page-aware plugins. The default export must be static JSON data.

`meta` creates only `<meta name="..." content="...">` elements. It is not a
general head-element API. Rendering combinations are documented in
[Rendering](./rendering).

A page that owns static HTML can add validated `.html` or `.htm` output aliases
through `document.aliases`. Aliases publish the same document at another file
path; they do not create another page or route.

### Client path segments

Directory nesting is route nesting:

```text
src/pages/
├── page.tsx                         # /
├── teams/
│   ├── page.tsx                     # /teams
│   └── $teamId/
│       └── page.tsx                 # /teams/:teamId
├── files/
│   └── $...splat/
│       └── page.tsx                 # /files/*
└── (marketing)/
    └── about/
        └── page.tsx                 # /about
```

A directory without `page.*` may organize descendants. Static URL segments
must start with a letter or number. evjs rejects malformed segments, duplicate
paths, ambiguous dynamic shapes, and non-terminal splats.

For the catch-all page above, `usePageParams("/files/$")._splat` returns
`"guides/start"` at `/files/guides/start` and `""` at `/files`. To link to
the first URL, use `<Link to="/files/$" params={{ _splat: "guides/start" }} />`.

### Server route paths

Server routes follow the same directory-owned idea under `src/apis`:

```text
src/apis/
├── health/
│   └── api.ts                       # /health
├── users/
│   ├── api.ts                       # /users
│   ├── schema.ts                    # route-owned helper
│   └── $userId/
│       └── api.ts                   # /users/:userId
└── (internal)/
    └── metrics/
        └── api.ts                   # /metrics
```

Server route paths support static, `$param`, and `(group)` segments. Catch-all,
optional, and bracket syntaxes are not supported. Page routes and API routes
share the request pathname space, so conflicting patterns fail validation.

### Middleware order

Make global order explicit in `src/middlewares/middleware.ts`:

```ts title="src/middlewares/middleware.ts"
import type { MiddlewareChain } from "@evjs/ev/middleware";
import authentication from "./authentication";
import tracing from "./tracing";

export default [tracing, authentication] satisfies MiddlewareChain;
```

The complete order is plugin contributions, application global middleware,
the method chain, and the handler. Arrays run left to right; work after
`await next()` unwinds in reverse. Automatic OPTIONS and 405 responses run
only global middleware.

Import middleware types and `requestLogger` from `@evjs/ev/middleware`.
Use `withMiddlewares(handler, [auth, validate])` from `@evjs/ev/api` for one
HTTP method. Import shared chains into each method that needs them. Explicit HEAD uses
its own chain; automatic HEAD uses GET's chain. Import request context helpers
from `@evjs/ev/server-context`. See [API Routes and Middleware](./server-routes)
for method behavior and the complete authoring contract.

## SPA and MPA structure

Both modes read the same page tree:

```ts title="ev.config.ts"
import { defineConfig } from "@evjs/ev";

export default defineConfig({
  routing: { mode: "spa" }, // or "mpa"
});
```

- SPA supports dynamic segments, catch-alls, layouts, boundaries, and
  client-side navigation. An optional `routing.basepath` prefixes deployed
  browser paths without changing the Page tree or authored route paths.
  To load eligible Pages on demand, enable [`routing.lazyRoutes`](./config#routing).
- MPA uses static page paths only and creates an independent HTML document for
  each page. Layouts still compose around pages.

See [Pages and Routing](./client-routes) for authoring and
[Rendering](./rendering) for delivery choices.

## Shared versus colocated code

Decide where code belongs by where it is used, not by file type:

| Code | Suggested location |
| --- | --- |
| Used by one page or route | Inside that page or API route directory |
| Shared by several pages in one feature | `src/features/<feature>` |
| Shared visual primitive | `src/components` |
| Cross-cutting utility or infrastructure | `src/lib` |
| Static public file | `public` |

This convention keeps page directories understandable without turning
`src/pages` into a collection of thin entry files.

## Use an explicit route tree

Most applications should use `routing.mode` and the file conventions above.
Projects that need to maintain a programmatic SPA route tree can use
`application.routes`. It cannot be combined with `routing` and does not support
MPA.

Read [Custom Routing and Runtimes](./advanced-conventions) before choosing
that model.

## HTTP method descriptors

In `api.*`, an uppercase HTTP method export can be a handler function or an object with a `handler` function. The containing directory still determines the route path. Descriptor metadata is owned by framework plugins; the HTTP runtime extracts the original handler and preserves middleware composition, streaming responses, HEAD and OPTIONS behavior.

```ts
export const GET = {
  handler(request: Request): Response {
    return Response.json({ method: request.method });
  },
};
```

`src/apis/**/http.*` groups named `http.get/post/...` bindings from `@evjs/ev/api`; existing `{ method, path?, handler }` operation descriptors are also supported. Export names express business operations, such as `listOrders` or `createOrder`; uppercase HTTP verbs such as `GET` and `POST` are rejected as export names. Its directory supplies a URL prefix, and each operation supplies a path suffix (default `/`). Multiple operations may share one file and one URL when their HTTP methods differ. Middleware and runtime execution use the same chain as `api.*`. Keep exactly one `api.*` or `http.*` anchor per route directory. Both feed the same development server, route types, HTTP client metadata, and production build graph. Framework plugins may use the filename to distinguish deployment policies.
