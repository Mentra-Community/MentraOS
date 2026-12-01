import {expect, test} from "bun:test"
import {mkdtempSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"

import {runScenarios, VARIANTS, type Miniapp} from "./scenario"

// Real headless Chrome: the installed one, or CHROME_PATH.
const page = (name: string): Miniapp => ({
  packageName: "com.example.harness",
  ui: join(import.meta.dir, "fixtures", name),
  start: (fake) => void fake.session.ui.handle("greeting" as never, (() => "Hello from the background") as never),
})
const run = (name: string, see = "Hello") =>
  runScenarios(page(name), [{name, about: name, steps: [{open: ""}, {see}, {wait: 100}]}], {
    out: mkdtempSync(join(tmpdir(), "harness-")),
    variants: VARIANTS.slice(0, 1),
  })

test("a page answered through the app's bridge passes", async () => {
  const [result] = await run("clean", "Hello from the background")
  expect(result!.checks).toEqual([{step: 'see "Hello from the background"', ok: true}])
  expect(result!.ok).toBe(true)
}, 30_000)

test("an error on the page, or a request off its origin, fails the scenario though its steps passed", async () => {
  const [result] = await run("broken")
  expect(result!.ok).toBe(false)
  const details = result!.checks.filter((check) => !check.ok).map((check) => check.detail)
  expect(details).toContainEqual(expect.stringContaining("page error: boom"))
  expect(details).toContainEqual(expect.stringContaining("the page tried to load https://example.com/tracker"))
}, 30_000)
