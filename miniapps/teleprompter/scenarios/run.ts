/**
 * Teleprompter's screen scenarios on the miniapp harness: `bun run scenarios` (from the miniapp's folder), which builds
 * the screen first. See scenarios.ts, and the harness's README for the options.
 */
import {join} from "node:path"

import {main} from "@mentra/miniapp-harness"

import {SCENARIOS} from "./scenarios"
import {teleprompter} from "./teleprompter"

await main(teleprompter, SCENARIOS, join(import.meta.dir, "out"))
