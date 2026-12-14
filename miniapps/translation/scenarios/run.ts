/**
 * Translation's screen scenarios on the miniapp harness: `bun run scenarios` (from the miniapp's folder), which builds the
 * screen first. See scenarios.ts, and the harness's README for the options.
 */
import {join} from "node:path"

import {main} from "@mentra/miniapp-harness"

import {translation} from "./translation"
import {SCENARIOS} from "./scenarios"

await main(translation, SCENARIOS, join(import.meta.dir, "out"))
