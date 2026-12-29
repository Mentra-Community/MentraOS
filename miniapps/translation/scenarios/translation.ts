/**
 * Translation on the miniapp harness: its real background (`TranslationController`, as `background/index.ts` starts it)
 * on a fake phone and glasses, in the scenario's language (`session.language`).
 */
import {join} from "node:path"

import type {Miniapp, Scenario} from "@mentra/miniapp-harness"
import type {TranscriptionLanguage} from "@mentra/miniapp"

import {TranslationController} from "../src/background/controllers/TranslationController"

export interface TranslationScenario extends Scenario {
  /** The person's language in the Mentra App (default English). */
  language?: TranscriptionLanguage
}

export const translation: Miniapp<TranslationScenario> = {
  packageName: "com.mentra.translation",
  ui: join(import.meta.dir, "../dist/ui"),
  session: (scenario) => ({language: scenario.language ?? "en-US"}),
  start: (fake) => {
    void new TranslationController(fake.session).start()
  },
}
