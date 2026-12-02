/**
 * Framework-generated RSC page bootstrap runtime.
 */

import { scheduleRscRuntimeStart } from "./rsc.js";

export type {
  ReactRscModelOptions,
  ReactRscMountOptions,
  ReactRscRuntimeBootstrap,
} from "./rsc.js";
export {
  createReactRscModel,
  mountReactRscPage,
  startReactRscPageRuntime,
  unmountReactRscPage,
} from "./rsc.js";

scheduleRscRuntimeStart();
