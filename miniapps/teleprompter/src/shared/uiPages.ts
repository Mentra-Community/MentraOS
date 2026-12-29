import type {UiPage} from "../background/uiNavigate"

/**
 * The pages the `ui_navigate` action can show, by route: the one list of them. miniapp.json's `ui_navigate` takes these
 * routes as its `route` enum and `routesLine` of them in its description: the page manifest Mentra AI reads to open
 * any page by voice (a test keeps them equal).
 */
export const UI_PAGES: UiPage[] = [
  {
    page: "script",
    aliases: ["main", "home", "my script", "edit script", "script editor", "teleprompter", "playback", "controls"],
    route: "/",
  },
  {
    page: "settings",
    aliases: ["teleprompter settings", "preferences", "options", "speed", "words per minute", "display settings"],
    route: "/settings",
  },
]
