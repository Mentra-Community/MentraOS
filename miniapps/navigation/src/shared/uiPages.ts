import type {UiPage} from "../background/uiNavigate"

/**
 * The pages the `ui_navigate` action can show, by route: the one list of them. miniapp.json's `ui_navigate` takes these
 * routes as its `route` enum and `routesLine` of them in its description: the page manifest Mentra AI reads to open
 * any page by voice (a test keeps them equal). The router's routes (ui/router.tsx) for each are in `routeFor`.
 */
export const UI_PAGES: UiPage[] = [
  {page: "map", aliases: ["main", "home", "navigation", "directions", "current trip", "where am i"], route: "/"},
  {
    page: "search",
    aliases: [
      "search a place",
      "search places",
      "find a place",
      "where to",
      "destination",
      "recent places",
      "saved places",
    ],
    route: "/search",
  },
  {page: "add place", aliases: ["save a place", "add a place", "new place", "add favorite"], route: "/add-place"},
  {page: "set home", aliases: ["home address", "set home address", "add home"], route: "/add-place/home"},
  {page: "set work", aliases: ["work address", "set work address", "add work"], route: "/add-place/work"},
  {
    page: "settings",
    aliases: ["navigation settings", "preferences", "options", "units", "voice guidance", "minimap"],
    route: "/settings",
  },
]
