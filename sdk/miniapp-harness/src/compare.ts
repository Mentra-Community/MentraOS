/**
 * Before and after: a branch's screenshots next to its base's, for a PR that changes a miniapp's screen. Each shot
 * that differs (or is new, or gone) becomes one image, before on the left and after on the right, in `<out>/compare/`,
 * with `compare.md` listing them.
 */
import {existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs"
import {dirname, join} from "node:path"

import type {Browser} from "playwright-core"

import type {ScenarioResult} from "./scenario"

export interface Compared {
  /** The shot, relative to both output folders. */
  shot: string
  /** The side-by-side image, relative to the after folder. */
  image: string
  change: "changed" | "new" | "gone"
}

const dataUrl = (file: string) => `data:image/png;base64,${readFileSync(file).toString("base64")}`

const shotsOf = (dir: string): string[] => {
  const file = join(dir, "results.json")
  if (!existsSync(file)) throw new Error(`No results in ${dir}: run the scenarios there first.`)
  return (JSON.parse(readFileSync(file, "utf8")) as ScenarioResult[]).flatMap((result) =>
    result.shots.filter((shot) => !shot.includes("/failed-")),
  )
}

/** Compares the shots in `after` (this run) with those in `before` (the base's run). */
export async function compare(browser: Browser, before: string, after: string): Promise<Compared[]> {
  const was = new Set(shotsOf(before))
  const is = new Set(shotsOf(after))
  const found: Compared[] = []
  for (const shot of new Set([...was, ...is])) {
    const old = was.has(shot) ? readFileSync(join(before, shot)) : null
    const now = is.has(shot) ? readFileSync(join(after, shot)) : null
    if (old && now && old.equals(now)) continue
    found.push({shot, image: join("compare", shot), change: !old ? "new" : !now ? "gone" : "changed"})
  }
  const page = await browser.newPage({viewport: {width: 900, height: 800}})
  try {
    for (const item of found) {
      const side = (label: string, file: string | null) =>
        `<figure><figcaption>${label}</figcaption>${file ? `<img src="${dataUrl(file)}">` : "<p>none</p>"}</figure>`
      await page.setContent(
        `<style>body{margin:0;font:600 20px system-ui;background:#fff}main{display:flex;gap:24px;padding:16px;width:max-content}` +
          `figure{margin:0}figcaption{padding:0 0 8px}img{width:400px;border:1px solid #ccc;display:block}p{width:400px;color:#888}</style>` +
          `<main>${side("Before", item.change === "new" ? null : join(before, item.shot))}${side("After", item.change === "gone" ? null : join(after, item.shot))}</main>`,
      )
      mkdirSync(dirname(join(after, item.image)), {recursive: true})
      await page.locator("main").screenshot({path: join(after, item.image)})
    }
  } finally {
    await page.close()
  }
  const lines = found.length
    ? found.map((item) => `- ${item.shot} (${item.change}): ${item.image}`)
    : ["No screenshot changed."]
  writeFileSync(join(after, "compare.md"), `${lines.join("\n")}\n`)
  return found
}
