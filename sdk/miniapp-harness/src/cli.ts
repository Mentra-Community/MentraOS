/**
 * A miniapp's `scenarios` script: `main(miniapp, scenarios)` reads the command line, runs them and exits non-zero when
 * one fails.
 *
 *   bun run scenarios                       every scenario, in light and dark on a small and a large phone
 *   bun run scenarios --only vin,settings   these scenarios
 *   bun run scenarios --quick               the small phone in light only
 *   bun run scenarios --out <folder>        where the screenshots and results go (default: scenarios/out)
 *   bun run scenarios --video               also <out>/video.mp4: the screens the contact sheet shows, as they played
 *   bun run scenarios --compare <folder>    then each shot that differs from that run's (the base branch's), before
 *                                           and after side by side in <out>/compare/, listed in <out>/compare.md
 *   bun run scenarios --list                the scenarios, by name
 */
import {resolve} from "node:path"

import {compare} from "./compare"
import {launchChrome, runScenarios, VARIANTS, type Miniapp, type Scenario} from "./scenario"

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
  const results = await runScenarios(miniapp, scenarios, {
    out,
    only: option("--only")?.split(","),
    variants: args.includes("--quick") ? VARIANTS.slice(0, 1) : VARIANTS,
    video: args.includes("--video"),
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
