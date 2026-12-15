/**
 * Teleprompter on the miniapp harness: its real background (`TeleprompterController`, as `background/index.ts` starts
 * it) on a fake phone and glasses.
 */
import {join} from "node:path"

import type {Miniapp, Scenario} from "@mentra/miniapp-harness"

import {TeleprompterController} from "../src/background/controllers/TeleprompterController"

export const teleprompter: Miniapp<Scenario> = {
  packageName: "com.mentra.teleprompter",
  ui: join(import.meta.dir, "../dist/ui"),
  start: (fake) => {
    void new TeleprompterController(fake.session).start()
  },
}
