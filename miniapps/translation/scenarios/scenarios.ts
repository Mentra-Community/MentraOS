import type {TranslationScenario} from "./translation"

/** The header's target language chip, whatever it shows. */
const TARGET_BUTTON = /Same as my language|English|Spanish|French/

/** The version at the foot of Settings. */
const VERSION = /^Version \d/

export const SCENARIOS: TranslationScenario[] = [
  {
    name: "my-language-spanish",
    about: 'A Spanish speaker\'s translations go into their language, shown as "Same as my language"',
    language: "es-ES",
    steps: [
      {open: ""},
      {see: "Same as my language"},
      {shot: "home"},
      {tap: TARGET_BUTTON},
      {see: "Español"},
      {shot: "target"},
    ],
  },
  {
    name: "picked-target",
    about: "A target picked in Translation overrides the person's language",
    language: "es-ES",
    storage: {targetLanguage: "fr"},
    steps: [{open: ""}, {see: "French"}, {tap: TARGET_BUTTON}, {shot: "target"}],
  },
  {
    name: "settings",
    about: "Settings open from the capsule's gear and close with Back",
    steps: [
      {open: ""},
      {see: "Waiting for speech."},
      {tap: "Settings"},
      {see: "Glasses Display Settings"},
      {notSee: "Target"},
      {shot: "settings"},
      {tap: "Wide"},
      {scrollTo: VERSION},
      {see: VERSION},
      {shot: "settings-foot"},
      {tap: "Back"},
      {see: "Waiting for speech."},
      {notSee: "Glasses Display Settings"},
    ],
  },
  {
    name: "target-cancel",
    about: "Cancel in the target language picker returns to the list, where the gear still opens Settings",
    steps: [
      {open: ""},
      {tap: TARGET_BUTTON},
      {see: "Any source language"},
      {tap: "Cancel"},
      {see: "Waiting for speech."},
      {tap: "Settings"},
      {see: "Glasses Display Settings"},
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
      {tap: "Back"},
      {see: "Translation needs cloud"},
      {shot: "developer"},
      {tap: "Settings"},
      {scrollTo: VERSION},
      ...Array.from({length: 7}, () => ({tap: VERSION})),
      {notSee: "Developer mode"},
    ],
  },
]
