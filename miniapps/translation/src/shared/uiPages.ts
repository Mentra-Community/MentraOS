import type {UiPage} from "../background/uiNavigate"

/**
 * The pages the `ui_navigate` action can show, by route: the one list of them. miniapp.json's `ui_navigate` takes these
 * routes as its `route` enum (a test keeps them equal).
 */
export const UI_PAGES: UiPage[] = [
  {page: "main", aliases: ["translation", "translations", "live translation", "home"], route: "/"},
  {page: "settings", aliases: ["translation settings", "display settings"], route: "/settings"},
  {page: "language", aliases: ["target language", "change language", "languages", "language picker"], route: "/language"},
]
