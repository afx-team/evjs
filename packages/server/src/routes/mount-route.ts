import { type HttpMethod, isHttpMethod } from "@evjs/shared";
import type { Hono, MiddlewareHandler } from "hono";
import { textResponse } from "../shared/responses.js";
import {
  getRouteHandlerPipeline,
  type RouteHandlerPipeline,
} from "./api-handler.js";
import { invokeRouteHandler } from "./invoke-handler.js";
import type {
  RouteHandler,
  RouteHandlerFn,
  RouteHandlerInput,
} from "./route-handler.js";

export interface GeneratedApiRoute {
  path: string;
  allow: string;
  methods: Partial<Record<HttpMethod, RouteHandlerInput>>;
  middlewares?: MiddlewareHandler[];
}

export function mountRoute(
  app: Hono,
  route: RouteHandler | GeneratedApiRoute,
  routeIndex: number,
  generatedAllow?: string,
): void {
  const methods = new Map<
    HttpMethod,
    RouteHandlerPipeline & { source: string }
  >();
  for (const [method, binding] of Object.entries(route.methods)) {
    if (!isHttpMethod(method)) continue;
    if (binding === undefined && generatedAllow === undefined) continue;
    // Generated code names the export, but its evaluated value can be a descriptor or a factory result.
    const handler = typeof binding === "function" ? binding : binding?.handler;
    if (typeof handler !== "function") {
      throw new Error(
        `[evjs] Route "${route.path}" ${method} handler must be a function.`,
      );
    }
    methods.set(method, {
      ...getRouteHandlerPipeline(handler, method),
      source: `createApp() routes[${routeIndex}].methods.${method}`,
    });
  }
  const allowedMethods = generatedAllow ?? [...methods.keys()].join(", ");
  if (generatedAllow !== undefined && !methods.has("OPTIONS")) {
    const options: RouteHandlerFn = () =>
      new Response(null, { status: 204, headers: { Allow: generatedAllow } });
    methods.set("OPTIONS", {
      handler: options,
      middlewares: [],
      source: "automatic OPTIONS",
    });
  }
  // Preserve Hono's implicit HEAD fallback for manually constructed routes.
  const get = methods.get("GET");
  if (get && !methods.has("HEAD")) methods.set("HEAD", get);

  const methodMiddlewares: MiddlewareHandler[] = [];
  for (const [method, pipeline] of methods) {
    for (const middleware of pipeline.middlewares) {
      methodMiddlewares.push(async (context, next) => {
        if (context.req.method === method) return middleware(context, next);
        await next();
      });
    }
  }

  // Hono matches HEAD through its GET router and removes the final body.
  // Register ALL and dispatch using the original request method so explicit
  // HEAD, automatic responses, and method middleware share the same context.
  const checkMethod: MiddlewareHandler = async (context, next) => {
    const method = context.req.method;
    if (!isHttpMethod(method) || !methods.has(method)) {
      // Existing 405 responses run global middleware, without route policy.
      return textResponse("Method Not Allowed", 405, { Allow: allowedMethods });
    }
    await next();
  };
  const dispatch: MiddlewareHandler = async (context) => {
    const method = context.req.method;
    const pipeline = isHttpMethod(method) ? methods.get(method) : undefined;
    if (pipeline) {
      return invokeRouteHandler(
        pipeline.handler,
        context.req.raw,
        context,
        pipeline.source,
      );
    }
    return textResponse("Method Not Allowed", 405, { Allow: allowedMethods });
  };
  if (!route.middlewares?.length && methodMiddlewares.length === 0) {
    app.on(["ALL"], [route.path], dispatch);
    return;
  }
  app.on(
    ["ALL"],
    [route.path],
    checkMethod,
    ...(route.middlewares ?? []),
    ...methodMiddlewares,
    dispatch,
  );
}
