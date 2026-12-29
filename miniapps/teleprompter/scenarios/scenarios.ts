import type {Scenario} from "@mentra/miniapp-harness"

const SCRIPT =
  "Good evening, everyone. Thank you for coming tonight.\n\nWe started this project three years ago with a simple idea: your notes should be in front of you, not in your hands."

/** The version at the foot of Settings. */
const VERSION = /^Version \d/

export const SCENARIOS: Scenario[] = [
  {
    name: "script",
    about: "A script on the cockpit, played from the top",
    storage: {script: SCRIPT},
    steps: [
      {open: ""},
      {see: "Teleprompter"},
      {see: "Ready"},
      {shot: "home"},
      {tap: "Play"},
      {see: "Scrolling"},
      {tap: "Pause"},
      {see: "Paused"},
    ],
  },
  {
    name: "settings",
    about: "Settings open from the capsule's gear and close with Back",
    storage: {script: SCRIPT},
    steps: [
      {open: ""},
      {see: "Ready"},
      {tap: "Settings"},
      {see: "Scroll speed"},
      {see: VERSION},
      {shot: "settings"},
      {tap: "Wide"},
      {tap: "Back"},
      {see: "Ready"},
      {notSee: "Scroll speed"},
    ],
  },
  {
    name: "developer-mode",
    about: "Seven taps on the version in Settings turn developer mode on, and seven more turn it off",
    storage: {script: SCRIPT},
    steps: [
      {open: ""},
      {tap: "Settings"},
      ...Array.from({length: 6}, () => ({tap: VERSION})),
      {notSee: "Developer mode"},
      {tap: VERSION},
      {see: "Developer mode"},
      {tap: "Back"},
      {see: /^w 0\/31/},
      {shot: "developer"},
      {tap: "Settings"},
      ...Array.from({length: 7}, () => ({tap: VERSION})),
      {notSee: "Developer mode"},
    ],
  },
]
