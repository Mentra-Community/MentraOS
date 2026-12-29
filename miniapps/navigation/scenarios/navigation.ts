/**
 * Maps on the miniapp harness: its real background (`NavigationController`, as `background/index.ts` starts it) on a
 * fake phone and glasses.
 *
 * The map itself never draws here. The harness lets the page load nothing from another host, Mapbox's tiles
 * included, so the `scenarios` script builds the screen without a Mapbox token, and this answers the screen's
 * question to its own origin for one (`lib/mapbox.ts`, as the dev server answers it) with none. The scenarios cover
 * the screens and controls around the map.
 */
import {mkdir} from "node:fs/promises"
import {join} from "node:path"

import type {Miniapp, Scenario} from "@mentra/miniapp-harness"

import {NavigationController} from "../src/background/NavigationController"

const ui = join(import.meta.dir, "../dist/ui")

await mkdir(join(ui, "api"), {recursive: true})
await Bun.write(join(ui, "api/config"), JSON.stringify({mapboxToken: ""}))

export const navigation: Miniapp<Scenario> = {
  packageName: "com.mentra.navigation",
  ui,
  start: (fake) => {
    new NavigationController(fake.session).start()
  },
}
