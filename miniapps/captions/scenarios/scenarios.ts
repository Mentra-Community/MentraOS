import type {CaptionsScenario} from "./captions"

/** The header's language button, whatever it shows. */
const LANGUAGE_BUTTON = /Same as my language|Auto|English|Español|French|Français/

export const SCENARIOS: CaptionsScenario[] = [
  {
    name: "my-language-spanish",
    about: "A Spanish speaker's captions follow their language, shown as \"Same as my language\"",
    language: "es-ES",
    steps: [
      {open: ""},
      {say: "Hola, ¿cómo estás?"},
      {see: "Same as my language"},
      {shot: "home"},
      {tap: LANGUAGE_BUTTON},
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
]
