import type {TranslationScenario} from "./translation"

/** The header's target language chip, whatever it shows. */
const TARGET_BUTTON = /Same as my language|English|Spanish|French/

export const SCENARIOS: TranslationScenario[] = [
  {
    name: "my-language-spanish",
    about: "A Spanish speaker's translations go into their language, shown as \"Same as my language\"",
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
]
