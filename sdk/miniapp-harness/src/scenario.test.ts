import {expect, test} from "bun:test"
import {existsSync, mkdtempSync, readdirSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"

import type {Browser} from "playwright-core"

import {launchChrome, runScenarios, VARIANTS, type Miniapp} from "./scenario"
import {findFfmpeg, joinClips, joinCommand} from "./video"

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

// Only lab Macs record (testing/agent/lanes/miniapp.ts installs Playwright's recorder there). On CI's Linux runner the
// second recorded page of a run hung in Playwright, so this runs on macOS only.
test.skipIf(process.platform !== "darwin")(
  "with video, each screen is recorded and the recordings joined into video.mp4",
  async () => {
    const out = mkdtempSync(join(tmpdir(), "harness-"))
    const steps = [{open: ""}, {see: "Hello"}, {wait: 300}]
    const results = await runScenarios(
      page("clean"),
      [
        {name: "first", about: "first", steps},
        {name: "second", about: "second", steps},
      ],
      {out, variants: VARIANTS.slice(0, 1), video: true},
    )
    expect(results.every((result) => result.ok && result.clip === undefined)).toBe(true)
    if (findFfmpeg()) {
      expect(existsSync(join(out, "video.mp4"))).toBe(true)
      expect(existsSync(join(out, "clips"))).toBe(false)
    } else {
      // Without ffmpeg the recordings stay, one per screen, for whoever wants them.
      const clips = readdirSync(join(out, "clips"), {recursive: true}).filter((file) => String(file).endsWith(".webm"))
      expect(clips).toHaveLength(2)
    }
  },
  60_000,
)

test("the join says why there's no video, and encodes to H.264 on the Mac's encoder there", async () => {
  expect(await joinClips([], "/nowhere/video.mp4", "ffmpeg")).toBe("no scenario opened the screen")
  expect(await joinClips(["a.webm"], "/nowhere/video.mp4", null)).toContain("ffmpeg isn't installed")
  expect(joinCommand("ffmpeg", "clips.txt", "video.mp4", "darwin")).toContain("h264_videotoolbox")
  expect(joinCommand("ffmpeg", "clips.txt", "video.mp4", "linux")).toContain("libx264")
})
