/**
 * `@mentra/engine/miniapp-view` — a miniapp's screen. Mount `MiniappView` to
 * open a miniapp the engine has installed; unmount it to close the screen.
 */
export {
  MiniappView,
  forgetMiniappActionsForTests,
  type MiniappScreen,
  type MiniappViewHandle,
  type MiniappViewProps,
  type MiniappViewStatus,
} from "./MiniappView"
export type {MiniappColorScheme, MiniappSafeArea, MiniappSideColumn} from "../utils/miniappGlobals"
export type {
  MiniappActionIcon,
  MiniappChrome,
  MiniappChromeAction,
  MiniappChromeEvent,
  MiniappChromeTab,
  MiniappChromeTabs,
} from "../utils/miniappChrome"
export {MAX_MINIAPP_ACTIONS} from "../utils/miniappChrome"
