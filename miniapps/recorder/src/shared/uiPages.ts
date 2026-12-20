import type {UiPage} from "../background/uiNavigate"

/**
 * The pages the `ui_navigate` action can show, by route: the one list of them. miniapp.json's `ui_navigate` takes these
 * routes as its `route` enum and `routesLine` of them in its description: the page manifest Mentra AI reads to open
 * any page by voice (a test keeps them equal). The live recording's two views show only while it records; with no
 * recording the screen stays on the list.
 */
export const UI_PAGES: UiPage[] = [
  {
    page: "recordings",
    aliases: ["main", "home", "list", "my recordings", "all recordings", "library", "history", "saved recordings"],
    route: "/",
  },
  {
    page: "search",
    aliases: ["search recordings", "find a recording", "search my recordings"],
    route: "/search",
  },
  {
    page: "recording",
    aliases: ["live recording", "current recording", "audio", "waveform", "recording screen"],
    route: "/recording",
  },
  {
    page: "live transcript",
    aliases: ["transcript", "recording transcript", "transcription"],
    route: "/recording/transcript",
  },
]
