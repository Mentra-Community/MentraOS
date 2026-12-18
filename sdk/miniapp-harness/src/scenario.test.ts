import {afterAll, beforeAll, expect, test} from "bun:test"
import {mkdtempSync, readFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"

import type {Browser} from "playwright-core"

import {
  FOLDABLE_VARIANTS,
  launchChrome,
  OLDER_APP_VARIANTS,
  runScenarios as runIn,
  VARIANTS,
  type Miniapp,
} from "./scenario"

// One Chrome for the file: under Bun 1.3 on CI's Linux runner, a run that launched its own Chrome after a dozen others
// lost it about 25 s in, its pipe to Chrome closed under it, and hung.
let browser: Browser
beforeAll(async () => {
  browser = await launchChrome()
})
afterAll(async () => {
  await browser.close()
})
const runScenarios: typeof runIn = (miniapp, scenarios, options) => runIn(miniapp, scenarios, {...options, browser})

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

test("a file whose name has a space in it is served", async () => {
  const [result] = await run("spaced-asset")
  expect(result!.checks.filter((check) => !check.ok)).toEqual([])
  expect(result!.ok).toBe(true)
}, 30_000)

test("an error on the page, or a request off its origin, fails the scenario though its steps passed", async () => {
  const [result] = await run("broken")
  expect(result!.ok).toBe(false)
  const details = result!.checks.filter((check) => !check.ok).map((check) => check.detail)
  expect(details).toContainEqual(expect.stringContaining("page error: boom"))
  expect(details).toContainEqual(expect.stringContaining("the page tried to load https://example.com/tracker"))
}, 30_000)

test("without Google Chrome, Playwright's own Chromium; with neither, an error that says how to get one", async () => {
  const tried: unknown[] = []
  const browser = {} as Browser
  const noChrome = async (options: {channel?: string}) => {
    tried.push(options)
    if (options.channel) throw new Error("Chromium distribution 'chrome' is not found")
    return browser
  }
  expect(await launchChrome(undefined, noChrome)).toBe(browser)
  expect(tried).toEqual([{channel: "chrome"}, {}])
  const nothing = async () => {
    throw new Error("not found")
  }
  await expect(launchChrome(undefined, nothing)).rejects.toThrow("playwright-core install --only-shell chromium")
})

test("the keyboard is drawn over the screen and told to the page, as the Mentra App on iPhone tells it", async () => {
  const out = mkdtempSync(join(tmpdir(), "harness-"))
  const [result] = await runScenarios(
    page("keyboard"),
    [
      {
        name: "keyboard",
        about: "keyboard",
        steps: [
          {open: ""},
          {see: "No keyboard, reported"},
          {fill: "Type here", text: "Hi"},
          {keyboard: 336},
          {see: "Keyboard 336 (336)"},
          {see: "CSS 336px"},
          {keyboard: 0},
          {see: "Keyboard 0 (0)"},
        ],
      },
    ],
    {out, variants: VARIANTS.slice(0, 1)},
  )
  expect(result!.checks.filter((check) => !check.ok)).toEqual([])
  expect(result!.ok).toBe(true)
}, 30_000)

test("a field being typed in that stays under the keyboard fails the scenario", async () => {
  const [result] = await runScenarios(
    page("keyboard-covered"),
    [{name: "covered", about: "covered", steps: [{open: ""}, {fill: "Type here", text: "Hi"}, {keyboard: 336}]}],
    {out: mkdtempSync(join(tmpdir(), "harness-")), variants: VARIANTS.slice(0, 1)},
  )
  expect(result!.ok).toBe(false)
  expect(result!.checks.filter((check) => !check.ok).map((check) => check.detail)).toContainEqual(
    expect.stringContaining("the field being typed in (Type here) is under the keyboard"),
  )
}, 30_000)

test("a long press holds a pointer on the control, then lifts it there", async () => {
  const [result] = await runScenarios(
    page("hold"),
    [{name: "hold", about: "hold", steps: [{open: ""}, {longPress: "Hold me"}, {see: "Held, then let go"}]}],
    {out: mkdtempSync(join(tmpdir(), "harness-")), variants: VARIANTS.slice(0, 1)},
  )
  expect(result!.checks).toEqual([{step: 'see "Held, then let go"', ok: true}])
}, 30_000)

test("a control greyed out with aria-disabled still takes the tap, as it does a person's", async () => {
  const [result] = await runScenarios(
    page("greyed"),
    [{name: "greyed", about: "greyed", steps: [{open: ""}, {tap: "Form incomplete"}, {see: "Shown what's missing"}]}],
    {out: mkdtempSync(join(tmpdir(), "harness-")), variants: VARIANTS.slice(0, 1)},
  )
  expect(result!.checks).toEqual([{step: 'see "Shown what\'s missing"', ok: true}])
}, 30_000)

test("neverSee catches a screen shown only for a moment, which notSee after it misses", async () => {
  const [result] = await runScenarios(
    page("flash"),
    [
      {
        name: "flash",
        about: "flash",
        steps: [
          {open: ""},
          {neverSee: "Loading"},
          {neverSee: /Missing/},
          {tap: "Go"},
          {see: "Done"},
          {notSee: "Loading"},
        ],
      },
    ],
    {out: mkdtempSync(join(tmpdir(), "harness-")), variants: VARIANTS.slice(0, 1)},
  )
  expect(result!.checks).toEqual([
    {step: 'see "Done"', ok: true},
    {step: 'notSee "Loading"', ok: true},
    {step: 'neverSee "Loading"', ok: false, detail: 'it was shown: "Loading"'},
    {step: "neverSee /Missing/", ok: true},
  ])
}, 30_000)

test("a control under the capsule menu fails the scenario, and the menu takes the tap meant for it", async () => {
  const [result] = await runScenarios(
    page("capsule"),
    [{name: "capsule", about: "capsule", steps: [{open: ""}, {tap: "Below"}, {see: "Tapped Below"}]}],
    {out: mkdtempSync(join(tmpdir(), "harness-")), variants: VARIANTS.slice(0, 1)},
  )
  expect(result!.ok).toBe(false)
  expect(result!.checks).toContainEqual({step: 'see "Tapped Below"', ok: true})
  expect(result!.checks).toContainEqual({
    step: "the page",
    ok: false,
    detail: `"Add" is under the capsule menu, where a tap reaches the app's minimize and close`,
  })
  const [tapped] = await runScenarios(
    page("capsule"),
    [{name: "capsule-tap", about: "capsule", steps: [{open: ""}, {tap: "Add"}]}],
    {out: mkdtempSync(join(tmpdir(), "harness-")), variants: VARIANTS.slice(0, 1)},
  )
  expect(tapped!.checks[0]).toMatchObject({step: 'tap "Add"', ok: false})
}, 60_000)

test("the capsule menu stays above a modal dialog, and a control it clips off doesn't count", async () => {
  const [modal] = await runScenarios(
    page("capsule-modal"),
    [{name: "capsule-modal", about: "capsule", steps: [{open: ""}, {tap: "Open"}, {see: "A sheet"}, {tap: "Close"}]}],
    {out: mkdtempSync(join(tmpdir(), "harness-")), variants: VARIANTS.slice(0, 1)},
  )
  expect(modal!.checks).toContainEqual({step: 'see "A sheet"', ok: true})
  expect(modal!.checks).toContainEqual(expect.objectContaining({step: 'tap "Close"', ok: false}))
  const [clipped] = await runScenarios(
    page("capsule-clipped"),
    [{name: "capsule-clipped", about: "capsule", steps: [{open: ""}, {see: "First row"}]}],
    {out: mkdtempSync(join(tmpdir(), "harness-")), variants: VARIANTS.slice(0, 1)},
  )
  expect(clipped!.ok).toBe(true)
}, 60_000)

test("a fixed control under the capsule counts though a container that hides its overflow holds it", async () => {
  const [result] = await runScenarios(
    page("capsule-fixed"),
    [{name: "capsule-fixed", about: "capsule", steps: [{open: ""}, {see: "Inside"}]}],
    {out: mkdtempSync(join(tmpdir(), "harness-")), variants: VARIANTS.slice(0, 1)},
  )
  expect(result!.checks).toContainEqual({
    step: "the page",
    ok: false,
    detail: `"Add" is under the capsule menu, where a tap reaches the app's minimize and close`,
  })
  // Unless the container holds its fixed children (a transform, or `translate` alone): then it clips them again.
  for (const fixture of ["capsule-held", "capsule-held-translate"]) {
    const [held] = await runScenarios(
      page(fixture),
      [{name: fixture, about: "capsule", steps: [{open: ""}, {see: "Held"}]}],
      {out: mkdtempSync(join(tmpdir(), "harness-")), variants: VARIANTS.slice(0, 1)},
    )
    expect(held!.ok).toBe(true)
  }
}, 30_000)

test("the capsule menu comes back when the page takes out an open dialog it was in", async () => {
  const [result] = await runScenarios(
    page("capsule-removed"),
    [{name: "capsule-removed", about: "capsule", steps: [{open: ""}, {tap: "Open"}, {tap: "Remove"}, {tap: "Under"}]}],
    {out: mkdtempSync(join(tmpdir(), "harness-")), variants: VARIANTS.slice(0, 1)},
  )
  expect(result!.checks).toContainEqual(expect.objectContaining({step: 'tap "Under"', ok: false}))
  expect(result!.checks).not.toContainEqual(expect.objectContaining({step: 'tap "Remove"', ok: false}))
}, 30_000)

test("the action a page declares is the capsule's first button, and its press reaches the page", async () => {
  const [result] = await runScenarios(
    page("controls"),
    [
      {
        name: "controls",
        about: "controls",
        steps: [
          {open: ""},
          {see: "The host draws"},
          // The capsule is three buttons wide once it holds the action, and the page is told.
          {see: "Capsule 120"},
          {tap: "Settings"},
          {see: "Pressed action"},
          // A new document starts with nothing declared, and declares again.
          {reopen: true},
          {see: "Capsule 120"},
          {tap: "Settings"},
          {see: "Pressed action"},
        ],
      },
    ],
    {out: mkdtempSync(join(tmpdir(), "harness-")), variants: VARIANTS.slice(0, 1)},
  )
  expect(result!.checks.filter((check) => !check.ok)).toEqual([])
  expect(result!.ok).toBe(true)
}, 60_000)

test("in a side column, Back and the action are buttons under the capsule and the tabs are a rail", async () => {
  const [result] = await runScenarios(
    page("controls"),
    [
      {
        name: "controls-column",
        about: "controls",
        steps: [
          {open: ""},
          {see: "Capsule in the column"},
          {tap: "Back"},
          {see: "Pressed back"},
          {tap: "Settings"},
          {see: "Pressed action"},
          {tap: "All notes"},
          {see: "Pressed tab all"},
          {tap: "Today"},
          {see: "Pressed tab today"},
          {shot: "column"},
        ],
      },
    ],
    {out: mkdtempSync(join(tmpdir(), "harness-")), variants: FOLDABLE_VARIANTS.slice(0, 1)},
  )
  expect(result!.checks.filter((check) => !check.ok)).toEqual([])
  expect(result!.ok).toBe(true)
}, 60_000)

test("a control moving out from under a capsule that just widened isn't under it, and a tap goes to the control named exactly", async () => {
  const [result] = await runScenarios(
    page("controls-late"),
    [
      {
        name: "controls-late",
        about: "controls",
        steps: [{open: ""}, {tap: "Show action"}, {see: "Pressed show"}, {tap: "Back"}, {see: "Pressed back"}],
      },
    ],
    {out: mkdtempSync(join(tmpdir(), "harness-")), variants: VARIANTS.slice(0, 1)},
  )
  expect(result!.checks.filter((check) => !check.ok)).toEqual([])
  expect(result!.ok).toBe(true)
}, 30_000)

test("an older app draws nothing a page declares: the page is told so, and the capsule stays two buttons", async () => {
  const [result] = await runScenarios(
    page("controls"),
    [{name: "controls-older", about: "controls", steps: [{open: ""}, {see: "The page draws"}, {see: "Capsule 80"}]}],
    {out: mkdtempSync(join(tmpdir(), "harness-")), variants: OLDER_APP_VARIANTS},
  )
  expect(result!.ok).toBe(true)
  expect(result!.variant).toBe("small-light-older-app")
}, 30_000)

test("with video, each scenario's first screen streams as JPEGs, ten a second, while it plays", async () => {
  const out = mkdtempSync(join(tmpdir(), "harness-")),
    video = join(out, "frames.mjpeg")
  const steps = [{open: ""}, {see: "Hello"}, {wait: 1000}]
  const results = await runScenarios(
    page("clean"),
    [
      {name: "first", about: "first", steps},
      {name: "second", about: "second", steps},
    ],
    {out, variants: VARIANTS.slice(0, 2), video},
  )
  expect(results.every((result) => result.ok)).toBe(true)
  // A JPEG starts with FF D8 FF: about ten for each second a first screen was open, none for the second variant's.
  const bytes = readFileSync(video)
  let frames = 0
  for (
    let at = bytes.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
    at >= 0;
    at = bytes.indexOf(Buffer.from([0xff, 0xd8, 0xff]), at + 3)
  )
    frames++
  expect(frames).toBeGreaterThan(10)
  expect(frames).toBeLessThan(60)
}, 30_000)

test("with video to a pipe nothing reads, as when its recorder didn't start, the scenarios run without one", async () => {
  // Beside the scenarios' folder, which they empty first, as a lab run's is.
  const video = join(mkdtempSync(join(tmpdir(), "harness-")), "frames")
  expect(Bun.spawnSync(["mkfifo", video]).exitCode).toBe(0)
  const out = mkdtempSync(join(tmpdir(), "harness-"))
  const [result] = await runScenarios(
    page("clean"),
    [{name: "unread", about: "unread", steps: [{open: ""}, {see: "Hello"}]}],
    {out, variants: VARIANTS.slice(0, 1), video},
  )
  expect(result!.ok).toBe(true)
}, 30_000)
