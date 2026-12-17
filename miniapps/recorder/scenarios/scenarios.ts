import type {Recording, RecorderScenario} from "./recorder"

/** Three recordings in three months, the two newest backed up, against the harness's clock (June 1, 2026, 10:30 Pacific). */
const RECORDINGS: Recording[] = [
  {
    key: "rec-standup",
    title: "Standup notes",
    at: "2026-06-01T09:12:00-07:00",
    durationMs: 184_000,
    cloud: true,
    transcript:
      "Quick standup. The pairing fix is in review, the firmware build goes out this afternoon, and the store listing still needs screenshots.",
  },
  {
    key: "rec-dentist",
    title: "Dentist follow-up",
    at: "2026-05-31T14:41:00-07:00",
    durationMs: 47_000,
    cloud: true,
    transcript: "Call the dentist back on Tuesday about the appointment in July.",
  },
  {
    key: "rec-lecture",
    title: "Lecture, week four",
    at: "2026-04-14T11:05:00-07:00",
    durationMs: 3_125_000,
  },
]

/** The dialog's own button, not a row's "Delete recording". */
const DELETE = /^Delete$/
/**
 * The title of a recording made here. The background words its date in the time zone of the computer the scenarios
 * run on, so only the title's start is looked for.
 */
const MADE_HERE = /^Recording — /

export const SCENARIOS: RecorderScenario[] = [
  {
    name: "empty",
    about: "No recordings yet: the header, the search field and the record button",
    steps: [{open: ""}, {see: "Recorder"}, {see: "No recordings yet"}, {shot: "empty"}],
  },
  {
    name: "recordings",
    about: "Recordings by month, one opened to its transcript, then found and not found by search",
    recordings: RECORDINGS,
    steps: [
      {open: ""},
      {see: "JUNE 2026"},
      {see: "Standup notes"},
      {see: "Lecture, week four"},
      {see: "Backed up"},
      {shot: "list"},
      {tap: "Standup notes"},
      {see: "Share transcript"},
      {shot: "open"},
      {fill: "Search your recordings", text: "dentist"},
      {see: "Dentist follow-up"},
      {notSee: "Standup notes"},
      {fill: "Search your recordings", text: "zzz"},
      {see: /No matches for/},
      {shot: "no-matches"},
    ],
  },
  {
    name: "delete",
    about: "A recording's trash asks first: Cancel keeps it, Delete removes it",
    recordings: RECORDINGS,
    steps: [
      {open: ""},
      {see: "Standup notes"},
      {tap: "Delete recording"},
      {see: "Delete recording?"},
      {shot: "confirm"},
      {tap: "Cancel"},
      {notSee: "Delete recording?"},
      {see: "Standup notes"},
      {tap: "Delete recording"},
      {tap: DELETE},
      {notSee: "Delete recording?"},
      {notSee: "Standup notes"},
      {see: "Dentist follow-up"},
    ],
  },
  {
    name: "recording",
    about: "A recording: its waveform and transcript, paused, left for the list and returned to, then saved",
    steps: [
      {open: ""},
      {see: "No recordings yet"},
      {tap: "Start recording"},
      {see: "Listening…"},
      {see: "Glasses mic"},
      {shot: "recording"},
      {say: "Let's go through the launch checklist for Friday."},
      {tap: "Transcript"},
      {see: /launch checklist for Friday/},
      {shot: "transcript"},
      {tap: "Pause"},
      {see: "Resume"},
      {tap: "Resume"},
      {see: "Pause"},
      {tap: "Back"},
      {see: "No recordings yet"},
      {tap: "Return to recording"},
      {see: "Glasses mic"},
      {tap: "Stop"},
      {see: MADE_HERE},
      {notSee: "Glasses mic"},
    ],
  },
  {
    name: "discard",
    about: "A recording discarded from its header leaves nothing in the list",
    steps: [
      {open: ""},
      {tap: "Start recording"},
      {see: "Glasses mic"},
      {tap: "Discard recording"},
      {see: "No recordings yet"},
      {notSee: MADE_HERE},
    ],
  },
]
