# 配置

应用级选择放在 `ev.config.ts`。页面专属的元信息、渲染和插件选项放在相邻 `page.config.ts`。

```ts title="ev.config.ts"
import { defineConfig } from "@evjs/ev";

export default defineConfig({
  routing: { mode: "spa" },
});
```

推荐使用 TypeScript 配置，以获得字段补全和页面插件类型。

## 顶层选项

| 选项 | 用途 | 默认值 |
| --- | --- | --- |
| `routing` | 启用文件页面并选择 SPA 或 MPA | 声明后才启用 |
| `conventions` | 启用全部框架文件约定 | `true` |
| `dev` | 浏览器开发服务器 | 端口 `3000` |
| `logging` | 开发日志，包括浏览器到终端转发 | 默认转发浏览器错误 |
| `server` | 服务端运行时、构建解析与开发服务器 | 基础路径 `/__evjs`，开发端口 `3001` |
| `transport` | 浏览器到服务端的来源 | 同源 |
| `target` | 生产 Android 与 iOS 兼容目标 | 构建器默认值 |
| `polyfill` | 已启用目标的外部 core-js 来源 | 打包 core-js |
| `output` | 浏览器/服务端目录与资源 CORS 策略 | `dist/client`、`dist/server` |
| `plugins` | 安装并配置集成 | `[]` |
| `bundler` | 选择非默认构建器适配器 | CLI 使用 Utoopack |
| `application` | 程序化 SPA 路由树 | 未设置 |

## 路由

声明 `routing` 会启用 `src/pages/**/page.*` 文件页面树：

```ts
export default defineConfig({
  routing: {
    mode: "spa",
    basepath: "/next",
    html: "./index.html",
    mount: "#app",
  },
});
```

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `mode` | `"spa" \| "mpa"` | 必填的导航/文档模型 |
| `basepath` | `string` | 可选的 SPA 专属浏览器路由前缀 |
| `lazyRoutes` | `boolean` | 仅 SPA 支持。多页面 SPA 的生产构建默认按需加载较大的 Page。设为 `false` 可预先加载全部 Page，设为 `true` 可在开发和生产构建中拆分所有符合条件的 Page。 |
| `html` | `string` | 共享 HTML 模板，默认 `./index.html` |
| `mount` | `string` | React 挂载选择器，默认 `#app` |

页面根目录固定为 `src/pages`。SPA 与 MPA 读取相同页面文件，能力差异见[页面与路由](./client-routes)。
`basepath` 只能用于 SPA。页面文件、类型化路由路径和导航目标仍使用应用内相对路径，浏览器、开发服务器、SSR 与部署路径会统一添加此前缀。SPA 挂载在域名根路径时省略该字段。其值必须是 `/next` 这类绝对、非根级的静态路径。

默认策略按客户端渲染 Page 的源码和可解析的直接运行时依赖估算大小，小 Page 保留在主入口，以减少额外请求。实际下载量还受 Tree Shaking、共享模块及间接依赖影响。自动拆包仅考虑由组件函数、字面量常量等声明组成的 Page，以及同样由这类声明组成且没有后续依赖的本地模块，或声明了 `sideEffects: false` 或 `sideEffects: []` 的依赖包。顶层调用、注册操作、纯副作用导入、含间接导入的本地模块以及副作用未知的包默认预先加载。

路由匹配、布局和同目录的错误与未找到边界在启动时即可使用。导出 `validateSearch` 或 `pendingComponent` 的 Page 会预先加载，以便参与首次匹配。使用 `export *` 等无法静态确定导出名称的 Page 也会预先加载。拆分的 Page 在导航时加载模块，再调用对应的 `beforeLoad` 和 `loader`。

## 页面配置

可选的 `page.config.ts` 放在对应 `page.*` 文件旁：

```ts title="src/pages/profile/page.config.ts"
import { definePageConfig } from "@evjs/ev";

export default definePageConfig({
  title: "Profile",
  meta: {
    description: "View and update your profile.",
  },
  render: "ssr",
  hydrate: "load",
  plugins: {
    analytics: { channel: "profile" },
  },
});
```

| 字段 | 用途 |
| --- | --- |
| `title` | 页面的静态文档标题 |
| `meta` | 输出为命名 `<meta>` 的字符串映射 |
| `render` | `"csr"`、`"ssr"` 或 `"ssg"` |
| `hydrate` | 显式 SSR/SSG 页面的 `"load"` 或 `"none"` |
| `prerender` | 静态或部分预渲染选项 |
| `rsc` | 为 SSR 页面启用 RSC |
| `document.aliases` | 页面静态文档额外的 `.html` 或 `.htm` 输出路径 |
| `plugins` | 按已安装插件 id 保存的静态页面选项 |

默认导出必须是静态 JSON 数据。有效渲染组合见[渲染](./rendering)，插件作用域见[使用插件](./plugins)。

## 开发服务器

```ts
export default defineConfig({
  dev: {
    port: 4000,
    https: false,
    cliShortcuts: true,
    proxy: [
      {
        context: ["/backend"],
        target: "http://localhost:8080",
        pathRewrite: { "^/backend": "" },
        changeOrigin: true,
        secure: true,
      },
    ],
  },
  server: {
    dev: {
      port: 4001,
      https: false,
    },
  },
});
```

### `dev`

| 字段 | 类型 | 默认值 |
| --- | --- | --- |
| `port` | `number` | `3000` |
| `https` | `boolean \| { key, cert }` | `false` |
| `proxy` | `DevProxyRule[]` | `[]` |
| `cliShortcuts` | `boolean` | `true` |

代理规则支持 `context`、`target`，以及可选 `pathRewrite`、`changeOrigin` 和 `secure`。默认 Utoopack 适配器支持布尔形式的客户端 HTTPS；需要自定义客户端证书时选择 Webpack 适配器。

### `logging`

`logging.browserToTerminal` 使用与 Next.js 兼容的级别契约，仅影响采用
Utoopack 适配器的 `ev dev`：

| 值 | 转发到终端的浏览器输出 |
| --- | --- |
| `"error"` | 错误与未处理的 Promise rejection（默认值） |
| `"warn"` | 警告与错误 |
| `true` | 全部标准 console 级别 |
| `false` | 不转发 |

设置顶层 `logging: false` 可关闭可配置日志。必要的 CLI 生命周期输出与致命诊断仍会保留。Webpack 适配器目前尚未实现浏览器日志转发。

### `server.dev`

| 字段 | 类型 | 默认值 |
| --- | --- | --- |
| `port` | `number` | `3001` |
| `https` | `false \| { key, cert }` | `false` |

服务端 HTTPS 必须提供明确的 key/cert 对。URL、端口回退和重启行为见[本地开发](./dev)。

## 服务端

顶层 `resolve.alias` 和 `externals` 同时用于客户端与服务端构建。
`server.resolve.alias` 和 `server.externals` 覆盖服务端的同名配置。
运行环境需要提供 external 依赖。

```ts
export default defineConfig({
  resolve: { alias: { "shared-sdk": "./src/shared/sdk.ts" } },
  externals: { library: "Library" },
  server: { externals: { library: "commonjs library" } },
});
```

```ts
export default defineConfig({
  server: {
    basepath: "/__evjs",
    rsc: {
      endpoint: "/__evjs/rsc",
    },
    resolve: {
      alias: {
        "server-sdk": "./src/server/sdk.ts",
      },
    },
    externals: {
      "native-addon": "commonjs native-addon",
    },
  },
});
```

| 字段 | 用途 |
| --- | --- |
| `basepath` | 服务端函数、PPR 和 RSC 端点使用的前缀 |
| `rsc.endpoint` | 覆盖 RSC Flight 端点，本身不启用 RSC |
| `resolve.alias` | 仅服务端构建入口使用的模块别名 |
| `externals` | 仅服务端构建入口使用的外部模块请求 |
| `dev` | 服务端开发端口与 HTTPS |

`basepath` 默认 `/__evjs`。除非主机或反向代理占用它，否则保持默认。运行时路径必须是绝对静态 URL 路径，不能包含动态段、通配符、百分号转义或 `.`/`..` 段。

RSC 在页面 `page.config.ts` 中启用，而不是通过 `server.rsc`。

## 浏览器兼容性

同时设置两个最低平台以启用生产语法降级和 core-js：

```ts
export default defineConfig({
  target: {
    android: 6,
    ios: 10,
  },
});
```

最低接受 Android 5 和 iOS 8，两个字段都必填。这只改变生产客户端产物，不改变 Node.js 或服务端编译。

默认情况下，目标客户端入口会打包 `core-js/stable`。若改用外部 UMD 文件，请提供绝对 HTTP(S) URL：

```ts
export default defineConfig({
  target: { android: 6, ios: 10 },
  polyfill: {
    coreJs: "https://cdn.example.com/core-js-bundle.min.js",
  },
});
```

`polyfill` 只有与 `target` 一起才有效。它覆盖 ECMAScript 内建能力，不包含 `fetch`、`AbortController` 或 Streams 等 Web API。

## 输出

```ts
export default defineConfig({
  output: {
    client: "dist/public",
    server: "dist/runtime",
    crossOriginLoading: "anonymous",
  },
});
```

| 字段 | 类型 | 默认值 |
| --- | --- | --- |
| `client` | 项目相对路径 | `dist/client` |
| `server` | 项目相对路径 | `dist/server` |
| `crossOriginLoading` | `false \| "anonymous" \| "use-credentials"` | `"anonymous"` |

客户端和服务端目录必须是 `dist` 下分离且不嵌套的后代，不能包含空、`.` 或 `..` 路径段。

Utoopack 生产构建的客户端 JavaScript 入口使用 `[name].[contenthash:8].js`，
其他 JavaScript chunk 使用 `[contenthash:8].js`，入口和异步 CSS 均使用
`[contenthash:8].css`。入口名称用于区分页面，chunk 和样式使用简短的内容 hash 文件名。
开发模式使用 `[name].js` 和 `[name].css`。这些命名模板是框架默认行为，无需应用配置。

`crossOriginLoading` 设置生成 JavaScript/CSS 标签的 `crossorigin` 属性，并对动态代码块加载应用相同策略。

## 跨域服务端传输

同源应用无需传输配置。浏览器代码必须调用另一个源的 evjs 服务端时，设置绝对 URL：

```ts
export default defineConfig({
  transport: {
    baseUrl: "https://api.example.com",
  },
});
```

它配置服务端函数和根包 `api` HTTP 客户端等框架调用。`api` 保留 `baseUrl`
的完整路径前缀，页面路由 `basepath` 独立。可选的 `credentials`
（`omit`、`same-origin`、`include`）和字符串值 `headers` 提供请求默认值，
按“部署默认值 → 应用配置 → 单次请求选项”覆盖，headers 大小写不敏感合并。
这些配置会进入浏览器代码，不应存放服务端密钥。原生 `fetch` 不受影响。
用法见 [API 路由](./server-routes)。

## 插件

通过工厂函数安装插件：

```ts
import { analytics } from "@company/evjs-plugin-analytics";

export default defineConfig({
  plugins: [
    analytics({
      endpoint: "/events",
      debug: false,
    }),
  ],
});
```

工厂函数参数是插件的应用级配置。条件项可使用 `false`、`null` 或 `undefined`。支持页面配置的插件会在 `page.config.ts#plugins` 中以自身 id 提供页面配置契约。

应用选项与页面选项是独立契约，不会相互合并。详见[使用插件](./plugins)。

## 构建器

CLI 默认选择 Utoopack。只有应用需要另一适配器提供的能力或验证路径时才显式传入：

```ts
import { webpackAdapter } from "@evjs/bundler-webpack";

export default defineConfig({
  routing: { mode: "spa" },
  bundler: webpackAdapter,
});
```

改变构建器后运行 `ev inspect`，它会报告应用渲染选择需要的能力。

## 关闭文件约定

自行管理路由与运行时的应用可以一起关闭页面、API 路由和中间件文件发现：

```ts
export default defineConfig({
  conventions: false,
});
```

没有逐目录开关。`conventions: false` 不能与 `routing` 组合；被应用引用的 `"use server"` 模块和显式 `application.routes` 仍可用。

显式 SPA 路由树 API 见[自定义路由与运行时](./advanced-conventions)。
