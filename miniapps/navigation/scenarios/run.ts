/**
 * Maps' screen scenarios on the miniapp harness: `bun run scenarios` (from the miniapp's folder), which builds the
 * screen first. See scenarios.ts, and the harness's README for the options.
 */
import {join} from "node:path"

import {main} from "@mentra/miniapp-harness"

import {navigation} from "./navigation"
import {SCENARIOS} from "./scenarios"

await main(navigation, SCENARIOS, join(import.meta.dir, "out"))
