import type {UiPage} from "../background/uiNavigate"

/**
 * The pages the `ui_navigate` action can show, by route: the one list of them. miniapp.json's `ui_navigate` takes these
 * routes as its `route` enum and `routesLine` of them in its description: the page manifest Mentra AI reads to open
 * any page by voice (a test keeps them equal).
 */
export const UI_PAGES: UiPage[] = [
  {
    page: "captions",
    aliases: ["main", "home", "transcript", "transcripts", "live captions", "subtitles", "history"],
    route: "/",
  },
  {
    page: "settings",
    aliases: [
      "captions settings",
      "caption settings",
      "preferences",
      "options",
      "display settings",
      "offline captions",
      "caption position",
    ],
    route: "/settings",
  },
  {
    page: "language",
    aliases: [
      "languages",
      "captions language",
      "change language",
      "language picker",
      "spoken language",
      "language hints",
    ],
    route: "/language",
  },
]
