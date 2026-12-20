import type {CaptionsScenario} from "./captions"

/** The header's language button, whatever it shows. */
const LANGUAGE_BUTTON = /Auto detect|English|Español|French|Français/

/** The transcript list before anything is said. */
const EMPTY = /^Captions appear here as people speak/

/** The version at the foot of Settings. */
const VERSION = /^Version \d/

export const SCENARIOS: CaptionsScenario[] = [
  {
    name: "auto-detect-spanish",
    about: "A Spanish speaker's captions are Auto detect by default, which captions any language spoken",
    language: "es-ES",
    steps: [
      {open: ""},
      {say: "Hola, ¿cómo estás?"},
      {see: "Auto detect"},
      {shot: "home"},
      {tap: LANGUAGE_BUTTON},
      {see: "Any language spoken"},
      {see: "Español"},
      {shot: "language"},
    ],
  },
  {
    name: "picked-language",
    about: "A language picked in Captions overrides the person's",
    language: "es-ES",
    storage: {language: "fr"},
    steps: [{open: ""}, {see: "French"}, {tap: LANGUAGE_BUTTON}, {shot: "language"}],
  },
  {
    name: "settings",
    about: "Settings open from the capsule's gear and close with Back",
    steps: [
      {open: ""},
      {see: EMPTY},
      {tap: "Settings"},
      {see: "Speech to Text"},
      {shot: "settings"},
      {scrollTo: "Wide"},
      {tap: "Wide"},
      {scrollTo: VERSION},
      {see: VERSION},
      {shot: "settings-foot"},
      {tap: "Back"},
      {see: EMPTY},
      {notSee: "Speech to Text"},
    ],
  },
  {
    name: "language-cancel",
    about: "Cancel in the language picker returns to the list, where the gear still opens Settings",
    steps: [
      {open: ""},
      {tap: LANGUAGE_BUTTON},
      {see: "Afrikaans"},
      {tap: "Cancel"},
      {see: EMPTY},
      {tap: "Settings"},
      {see: "Speech to Text"},
    ],
  },
  {
    name: "developer-mode",
    about: "Seven taps on the version in Settings turn developer mode on, and seven more turn it off",
    steps: [
      {open: ""},
      {tap: "Settings"},
      {scrollTo: VERSION},
      ...Array.from({length: 6}, () => ({tap: VERSION})),
      {notSee: "Developer mode"},
      {tap: VERSION},
      {see: "Developer mode"},
      {shot: "developer-settings"},
      {tap: "Back"},
      {see: /^Cloud |^Offline captions/},
      {shot: "developer"},
      {tap: "Settings"},
      {scrollTo: VERSION},
      ...Array.from({length: 7}, () => ({tap: VERSION})),
      {notSee: "Developer mode"},
    ],
  },
]
