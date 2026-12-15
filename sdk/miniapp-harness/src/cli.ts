/**
 * A miniapp's `scenarios` script: `main(miniapp, scenarios)` reads the command line, runs them and exits non-zero when
 * one fails.
 *
 *   bun run scenarios                       every scenario, in light and dark on a small and a large phone
 *   bun run scenarios --only vin,settings   these scenarios
 *   bun run scenarios --quick               the small phone in light only
 *   bun run scenarios --foldable            a foldable iPhone closed, open, and open on its side (light)
 *   bun run scenarios --older-app           the small phone in light on a Mentra App that doesn't draw the controls
 *                                           a page declares (Back, its action, its tabs): the page draws them
 *   bun run scenarios --out <folder>        where the screenshots and results go (default: scenarios/out)
 *   bun run scenarios --video <file>        each scenario's first screen as it plays, as JPEGs ten a second (MJPEG)
 *   bun run scenarios --compare <folder>    then each shot that differs from that run's (the base branch's), before
 *                                           and after side by side in <out>/compare/, listed in <out>/compare.md
 *   bun run scenarios --headless            no window: by default, when a person is watching (watching.ts), each
 *                                           scenario's large phone in light plays in a Chrome window its size, a
 *                                           moment between steps, left open in a terminal until it's closed
 *   bun run scenarios --list                the scenarios, by name
 */
import {resolve} from "node:path"

import {compare} from "./compare"
import {
  FOLDABLE_VARIANTS,
  launchChrome,
  OLDER_APP_VARIANTS,
  runScenarios,
  VARIANTS,
  type Miniapp,
  type Scenario,
} from "./scenario"
import {personWatching} from "./watching"

export async function main<S extends Scenario>(
  miniapp: Miniapp<S>,
  scenarios: S[],
  defaultOut: string,
): Promise<never> {
  const args = process.argv.slice(2)
  const option = (name: string) => {
    const at = args.indexOf(name)
    return at === -1 ? undefined : args[at + 1]
  }
  if (args.includes("--list")) {
    for (const scenario of scenarios) console.log(`${scenario.name.padEnd(28)} ${scenario.about}`)
    process.exit(0)
  }
  const out = resolve(option("--out") ?? defaultOut)
  const started = performance.now()
  const headed = personWatching() && !args.includes("--headless")
  const results = await runScenarios(miniapp, scenarios, {
    out,
    only: option("--only")?.split(","),
    variants: args.includes("--foldable")
      ? FOLDABLE_VARIANTS
      : args.includes("--older-app")
        ? OLDER_APP_VARIANTS
        : args.includes("--quick")
          ? VARIANTS.slice(0, 1)
          : VARIANTS,
    video: option("--video"),
    headed,
    // Only a terminal is a person who can close them: an agent's run would wait on its windows forever.
    keepOpen: !!process.stdout.isTTY,
  })
  const failed = results.filter((result) => !result.ok)
  const base = option("--compare")
  if (base) {
    const browser = await launchChrome()
    const changed = await compare(browser, resolve(base), out).finally(() => browser.close())
    console.log(`\n${changed.length} screenshots differ from ${base}: ${resolve(out, "compare.md")}`)
  }
  console.log(
    `\n${results.length - failed.length} of ${results.length} passed in ${((performance.now() - started) / 1000).toFixed(1)} s. Screenshots and results: ${out}`,
  )
  process.exit(failed.length ? 1 : 0)
}
