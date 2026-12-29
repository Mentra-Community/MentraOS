/**
 * Captions on the miniapp harness: its real background (`CaptionsController`, as `background/index.ts` starts it) on a
 * fake phone and glasses, in the scenario's language (`session.language`).
 */
import {join} from "node:path"

import type {Miniapp, Scenario} from "@mentra/miniapp-harness"
import type {TranscriptionLanguage} from "@mentra/miniapp"

import {CaptionsController} from "../src/background/controllers/CaptionsController"

export interface CaptionsScenario extends Scenario {
  /** The person's language in the Mentra App (default English). */
  language?: TranscriptionLanguage
}

export const captions: Miniapp<CaptionsScenario> = {
  packageName: "com.mentra.captions",
  ui: join(import.meta.dir, "../dist/ui"),
  session: (scenario) => ({language: scenario.language ?? "en-US"}),
  start: (fake) => {
    void new CaptionsController(fake.session).start()
  },
}
