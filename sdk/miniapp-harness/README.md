# Miniapp harness

To watch a scenario, from the miniapp's folder (`miniapps/documentation`):

```bash
bun run scenarios --only session-offline
```

When a person is watching (on a Mac, in a terminal or Claude Code; not CI or SSH), each scenario's large phone in light
opens in a Chrome window that is its screen and nothing else (no tabs or address bar) and plays its steps a moment
apart, while the other three variants play headless alongside, as without a window. The window opens behind the app
you're in, which keeps your typing. In a terminal the windows stay open once their
scenario ends: look around, tap, and close them to finish. Elsewhere, as in an agent's run, each closes when its
scenario ends. `--headless` opens no window, as CI runs it; a lab run's page takes the same flag (`bun lab run`). It
needs Google Chrome (or `CHROME_PATH`) for its windows. `bun run scenarios --list` names the scenarios.

A miniapp's screen and background on a fake phone, in Chrome (the installed Google Chrome, `CHROME_PATH`, or
Playwright's headless Chromium after `bunx playwright-core install --only-shell chromium` here): no Mentra App build, no glasses, no lab. Each
scenario is data — what the phone holds, what the glasses do, what the backend answers — and the harness plays it on
the miniapp's real background, opens its built screen in light and dark on a small and a large phone, checks what it
shows and takes the screenshots. Docs' ten scenarios, four screens each, take about ten seconds.

```bash
bun run scenarios                        # from the miniapp's folder (miniapps/documentation)
bun run scenarios --only vin-misheard    # some scenarios
bun run scenarios --quick                # the small phone in light only
bun run scenarios --foldable             # a foldable iPhone (iPhone Duo) closed, open, and open on its side
bun run scenarios --older-app            # a Mentra App that draws only the capsule: the page draws its own controls
bun run scenarios --list
bun run scenarios --headless             # no windows, as CI runs it
bun run scenarios --compare <base out>   # before/after images for each screenshot that changed
bun run scenarios --video <file>         # the screens as they play, as JPEGs ten a second (MJPEG)
```

Screenshots, `results.json` and `summary.md` go to `scenarios/out/` (`--out` for elsewhere). A failed step saves what
the screen showed, `failed-<variant>.png`. `sheet.png` puts every scenario's shots on the first screen (small, light),
and every failed screen's, in one image.

With `--video`, each scenario's first screen (the first variant's) streams to the file or pipe as it plays: Chrome's
screencast of the page, as JPEGs written one after the other, ten a second, nothing while no screen is open. A lab run
of a miniapp's routine passes its recorder's pipe, and shows the video live at the top of its page
(`testing/agent/video.ts`). `ffplay` plays the file; `ffmpeg -f mjpeg -i <file> video.mp4` makes it a video.

## What is real and what is fake

- **The screen** is the miniapp's built `dist/ui`, served at a local origin. The page loads nothing else: a request to
  any other host is aborted, and it or any error on the page fails the scenario.
- **The bridge** is the Mentra App's own: the page gets its injected `window.MentraOS` globals
  (`mobile/modules/engine/src/utils/miniappGlobalsScript.ts`) and `window.mentra` shim (`mentraUiShim.ts`), and every
  frame goes through its `MentraUIRouter` to the session as the SDK's `UI_*` frames. The harness imports them, so a
  change to the bridge is the harness's change too, or fails to compile here.
- **The background** is the miniapp's own code, started on `fakeSession` from `@mentra/miniapp/testing` (the whole
  SDK session, typed against it): speech, photos, the glasses' connection, battery and wear state, configuration, permissions and
  storage are the scenario's.
- **The backend** is whatever the miniapp gives: Docs runs its real backend in this process and answers the model and
  vPIC from each scenario. A scenario's `routes` answer or fail any route first (`"*": "offline"`). A screen that syncs
  over a WebSocket to its backend gets the miniapp's `socket` on the other end, a server of its own for each variant:
  Notes plays its backend's sync protocol there from the scenario's notes. Any other socket the page opens is refused
  and fails the scenario.
- **The capsule menu** (minimize, close) is drawn over the page where the Mentra App draws it, at the `capsuleMenu`
  the page is given: it's in every screenshot and takes the taps under it. A button, link or field the screen shows
  under it fails the scenario, unless it was scrolled there.
- **The controls a page declares** (`useCapsuleAction`, `MiniappHeader`'s `onBack`, `MiniappTabs`) are drawn as the
  Mentra App draws them, and work: the actions are the capsule's first buttons on a phone, the first nearest
  minimize; on the foldable's screens with a status column, close, minimize and the actions are one capsule in that
  column, with Back under it, roughly where the system's own bar puts them on the phone (which moves them as the camera's housing grows), and the tabs are a rail at its
  foot. They carry the page's labels, so a scenario presses them by name, as any control
  (`{tap: "Settings"}`, `{tap: "Back"}`). With `--older-app` the harness draws the capsule only, as a Mentra App from
  before these controls does, and the SDK's components draw them in the page.
- **The keyboard** is a grey block over the bottom of the screen, as high as a `keyboard` step says, and the page is
  told how much of it it covers as the Mentra App on iPhone tells it (`useKeyboardInset`, `--mentra-keyboard-inset`),
  at once rather than as it slides. The page keeps its size under it, as on iPhone. A field being typed in that is
  still under it fails the scenario.
- **Time** starts at the same moment every run (2026-06-01 10:30 Pacific) in both the page and the background, and
  runs, so a scenario's screenshots are the same from one run to the next.

## Not covered

Native app screens (Home, the capsule menu's own sheets, permission sheets), OS prompts, the real web view's engine (Safari's
WebKit on iOS, Android's WebView), Bluetooth, Wi-Fi, the glasses' display and camera, and timing or camera performance.
Those need the lab's routines (`testing/`, the `verify-on-hardware` skill).

## Adding it to a miniapp

1. `@mentra/miniapp-harness` in its devDependencies, and `../../public/mentraos/sdk/miniapp-harness` in its
   `workspaces`.
2. `scenarios/<name>.ts`: a `Miniapp` — its package name, its built screen folder, the photos its scenarios show the
   camera, its backend (`fetch`, and `socket` for a screen that syncs over a WebSocket) and `start(fake)`, which starts
   its background as its `registerMiniapp` entry does.
3. `scenarios/scenarios.ts`: the scenarios. `scenarios/run.ts`: `await main(miniapp, SCENARIOS, outFolder)`.
4. A `scenarios` script that builds the screen and runs `scenarios/run.ts`: CI runs it for every PR that changes the
   miniapp (`.github/ci/run-miniapp.sh`). Add `scenarios/out/` to its `.gitignore`.

See `miniapps/documentation/scenarios/` for one, and `miniapps/notes/scenarios/` for one that syncs over a socket.

## A scenario

```ts
{
  name: "vin-misheard",
  about: "A VIN that doesn't check out is never kept",
  storage: {settings: JSON.stringify({setUp: true, v: 5})}, // what the phone kept
  configuration: WORKSPACE,                                   // a workspace's settings: modes, form templates
  connected: true,                                            // the glasses (default)
  routes: {"GET /api/reports": {status: 500}},                // backend answers or failures
  steps: [
    {open: ""},                       // the screen opens (a hash route)
    {tap: "New report"},              // a button, link or text by name; one greyed out with aria-disabled too
    {longPress: "Basement"},          // held 800 ms, then lifted: a long press (selects a row, opens a menu)
    {hearing: "the VIN is"},           // words still being said: a partial, not final
    {say: "the VIN is 1HGCM82643A004352"},
    {photo: "dent"},                  // the glasses' button, with this photo in front of the camera
    {battery: 12}, {connect: false},  // the glasses
    {wear: "not_worn"},               // taken off (session.glasses.onWearState)
    {tap: "Form"},
    {see: /doesn't check out/}, {notSee: "1HGCM82643A004352"},
    {neverSee: "Writing your report"}, // from here to the end, not even for a moment
    {scrollTo: "VIN"},
    {fill: "Notes", text: "Scratch"}, {keyboard: 336}, // the keyboard up, 336 px, as after a tap on a field; 0 puts it down
    {shot: "form"},                   // form-<phone>-<scheme>.png
  ],
}
```

Steps before the first `open` happen before the screen opens, as on a phone where the background ran first. A miniapp
adds its own fields (Docs: `model`, `vehicles`, `location`).

## Before and after in a PR

For a PR that changes a screen, run the scenarios on its base and on its branch, then compare:

```bash
git worktree add /tmp/base origin/dev && (cd /tmp/base/miniapps/<app> && bun install && bun run scenarios --out /tmp/before)
bun run scenarios --compare /tmp/before
```

Put the images `compare.md` lists in the PR's description (GitHub only through `gh`): commit them to the branch,
link each at that commit (`https://github.com/<owner>/<repo>/blob/<sha>/<path>?raw=true`), then delete them in the
next commit, so the links keep working (the PR keeps its commits) and the base branch never carries them. Add or change
the scenario that shows the change in the same PR.
