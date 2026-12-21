# @mentra/miniapp

SDK for building Mentra miniapps — local JavaScript running in the Mentra App on the phone, with an optional WebView UI and a typed session API for smart glasses.

> Developing this SDK or running the in-repo example from a fresh clone? Start at the **[SDK developer guide](../../../sdk/README.md)** (setup, build loop, doc map).
> Per-module deep dives (return shapes, events, error codes): **[`sdk/docs/`](../../../sdk/docs/README.md)**.
> Companion package: **[`@mentra/miniapp-cli`](../../../sdk/miniapp-cli/README.md)** — `mentra-miniapp` CLI (`dev`, `release`, `pack`, `manifest`, `permission`, `hardware`, `schema`). Per-command docs live there.
> Scaffolder: `bunx create-mentra-miniapp my-app`.
> Reference miniapp: [`examples/miniapp/`](../../../examples/miniapp).
> High-level walkthrough: [`agents/miniapp-sdk-overview.md`](../../../agents/miniapp-sdk-overview.md).

## Install

```bash
bun add @mentra/miniapp
# or
npm install @mentra/miniapp
```

`react` is an optional peer dependency — only required if you use `@mentra/miniapp/react`.

## Entry points

| Specifier                  | Contents                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| `@mentra/miniapp`          | `MiniappSession`, `NotConnectedError`, transports, manifest-types re-exports, module type exports |
| `@mentra/miniapp/react`    | React hooks + `<MentraProvider>` + `<MiniappHeader>`                                              |
| `@mentra/miniapp/protocol` | `MiniappRequestType`, `MiniappResponseType`, `MiniappStreamType`, `MiniappErrorCode`              |
| `@mentra/miniapp/testing`  | `fakeSession`: the whole session in memory, to test background code without hardware              |

## Quick start

```ts
import {MiniappSession} from "@mentra/miniapp"

const session = new MiniappSession()
await session.connect() // sends CONNECT, resolves on CONNECT_ACK

// render() replaces the whole frame; stable ids update in place, render([]) clears.
const box = {x: 0, y: 0, w: 576, h: 288} // raw device px — see session.capabilities.display
session.display.render([{type: "text", id: "hello", box, text: "hello"}])
const unsub = session.transcription.on((d) => session.display.render([{type: "text", id: "hello", box, text: d.text}]))
// later: unsub()
```

React:

```tsx
import {MentraProvider, useSession, useConnected} from "@mentra/miniapp/react"

function App() {
  const session = useSession() // shared session, auto-connects
  const ready = useConnected()
  // ...
}

// root:
;<MentraProvider>
  <App />
</MentraProvider>
```

## Session

`MiniappSession` is the only object you construct. It owns the transport, the request/response correlation map, the pre-ready outbound queue, the keepalive PONG, and the cached visibility / capabilities / color-scheme / permissions state.

### Lifecycle

```ts
const session = new MiniappSession(options?)
await session.connect()       // same Promise while in flight or connected; a failed attempt can be retried
session.isConnected()
session.disconnect()
```

`MiniappSessionOptions`:

- `packageName?: string` — overrides auto-detection from `window.MentraOS`
- `connectTimeoutMs?: number` — defaults to 10s
- transport-selection options from `createTransport` (`mode`, `transport`, `localSocket`)

### Lifecycle events

```ts
const off = session.on("ready", () => {})
session.off("ready", handler)
```

| Event          | Signature                                     |
| -------------- | --------------------------------------------- |
| `ready`        | `() => void` — fires once, on the handshake   |
| `disconnect`   | `(reason: string) => void`                    |
| `error`        | `(err: Error) => void`                        |
| `visibility`   | `("foreground" \| "background") => void`      |
| `capabilities` | `(caps: GlassesCapabilities \| null) => void` |
| `colorScheme`  | `("light" \| "dark") => void`                 |
| `permissions`  | `(perms: PermissionRecord) => void`           |
| `speakerState` | `(event: SpeakerStateEvent) => void`          |

Convenience wrappers: `onVisibilityChange`, `onCapabilitiesChange`, `onColorSchemeChange`. Each `on(...)` call also returns an unsubscribe function.

### Cached state

`session.userId`, `session.packageName`, `session.capabilities`, `session.visibility`, `session.colorScheme`, `session.ready` — populated from `CONNECT_ACK` and kept in sync via the lifecycle events above.

## Modules

All event subscribers return an `UnsubscribeFn`. Subscriptions are ref-counted: the SDK sends `SUBSCRIBE` when a stream's active state or routing metadata changes.

| Module                        | Methods                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session.display`             | `render(elements, opts?)` — scene API: diffed frames, stable-id in-place updates, `render([])` clears                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `session.speaker`             | `play({audioUrl})`, `speak(text, options?)`, `createStream({sampleRate?, volume?})` for bounded 16-bit PCM output, `stop()`, `onStateChange(handler)`                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `session.mic`                 | `onAudioChunk(handler)`, `onVoiceActivity(handler)`, `stop()`, `hasPermission`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `session.transcription`       | `on(handler, {processing?})`, `forLanguage(lang \| [langs], handler, {processing?})`, `configure({languageHints, vocabulary, diarization})`, `stop()`, `hasPermission`                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `session.translation`         | `forLanguagePair(from, to, handler)`, `stop()`, `hasPermission`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `session.input`               | `onButtonPress(handler)`, `onTouch(handler \| gesture, handler \| gestures, handler)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `session.location`            | `onUpdate(handler)`, `hasPermission`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `session.imu`                 | `onHeadPosition(handler)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `session.glasses`             | `onBattery(handler)`, `onConnection(handler)`, `onWifi(handler)`, `onWearState(handler)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `session.phone.notifications` | `on(handler)`, `onDismissed(handler)`, `stop()`, `hasPermission`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `session.phone.calendar`      | `listEvents({startsAt, endsAt, limit?})`, `hasPermission`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `session.phone`               | `onBattery(handler)`, `isWifiEnabled()`, `requestWifiEnable(reason?)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `session.system`              | `share(opts)`, `openUrl(url)`, `copyToClipboard(text)`, `download(opts)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `session.camera`              | `takePhoto({size?, mode?, compress?, sound?, saveToGallery?, zsl?, mfnr?, timeoutMs?, ...})`, `capture(options)` → `{photoId, captured, photo(), release()}`, plus `preview` with `preview: true`, `setFov({fov, roiPosition?} \| {preset})`, `hasPermission`                                                                                                                                                                                                                                                                                                                                |
| `session.led`                 | `turnOn({color?, ontime?, offtime?, count?})`, `turnOff()`, `blink(color, ontime, offtime, count)`, `solid(color, duration)` — resolve after the glasses acknowledge the RGB command                                                                                                                                                                                                                                                                                                                                                                                                         |
| `session.permissions`         | `has(type)`, `getAll()`, `onUpdate(handler)`, `onPermissionError(handler)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `session.storage`             | `get(key)`, `set(key, value)`, `delete(key)`, `list()` — strings only, scoped to `(userId, packageName)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `session.stream`              | `startUnmanaged({streamUrl, video?, audio?, sound?})`, `startManaged({restreamDestinations?, video?, audio?, sound?, ingest?})`, `stop(streamId?)` — stream video input fields are `width`, `height`, `bitrate`, and `fps`; resolved status reports effective frame rate as `resolvedConfig.video.fps`. Start resolves with `{streamId, status, resolvedConfig?}` after glasses report the publisher is streaming; managed starts also return playback URLs; `ingest` selects `"srt"` for HLS/recording or `"whip"` for low-latency WebRTC; stop is idempotent for an already-stopped stream |
| `session.dashboard`           | `setContent(mode, content)` — deferred; warns once and sends a fire-and-forget message that the local runtime ignores without rendering.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

`session.events` is **internal**. It exposes `subscribe(rawStreamType, handler)` only as a forward-compat escape hatch for new event types not yet wrapped on a domain module — prefer the typed module surface.

### Camera FOV

`await session.camera.setFov({fov, roiPosition})` applies a temporary, miniapp-owned FOV/ROI override and resolves with `CameraFovResult` after the ASG client reports the setting was applied following the camera restart cooldown. The host restores the previous live miniapp override—or the persistent 118-degree full-sensor base—when this miniapp closes. `roiPosition` accepts `"center"`, `"bottom"`, or `"top"` and defaults to `"center"`. You can also call `setFov({preset: "narrow" | "standard" | "wide"})`; presets map to 82, 102, and 118 degrees with center ROI. The call requires `CAMERA` in `miniapp.json` and rejects with `MiniappRequestError` if the host or glasses cannot apply it.

### Camera Photos

`await session.camera.takePhoto(...)` resolves once the photo is on the phone, kept as one of the miniapp's own `session.blob` entries for 30 minutes. Nothing is uploaded: the miniapp decides where the photo goes. The result is `{requestId, key, url?, mimeType, size, expiresAt}`: read the bytes with `session.blob.bytes(key)`, and show the photo in the miniapp's own screen with `url`. It needs Mentra App 3.5.0 or later (`"minHostVersion": "3.5.0"`). Glasses-side or phone-side failures such as `CAMERA_BUSY`, `BATTERY_LOW`, storage errors, or a failed Bluetooth transfer reject the promise; intermediate `photo_status` progress and request acceptance alone do not resolve it.

`session.camera.capture(options)` takes a photo in stages, for taking many in a row and keeping only some: `capture.captured` resolves when the camera is free for the next photo (photos are never refused because others are being sent; only one taken while another is being captured gets `CAMERA_BUSY`), with `preview: true`, `capture.preview` resolves with `{url, width, height}` (a `data:image/jpeg;base64,` preview of at most 500 px, sent over Bluetooth before the full photo; without it the glasses send none and the capture has no `preview`), `capture.photo()` resolves with the full photo as `takePhoto` does (it stays on the glasses until first asked for, for 30 minutes at most), and `capture.release()` deletes it from the glasses. `takePhoto(options)` is `capture(options).photo()` with no preview, releasing the glasses' copy once the photo is on the phone.

`session.camera.open({size, sound})` opens the camera for a stretch of work (documenting a site, a walk-through). While it is open the camera stays warm, so each photo is taken at once, and the Mentra App holds the glasses Wi-Fi for it. `await camera.capture(options)` takes one photo now (a tap), with these options over the session's; it works over Bluetooth too. To take photos back to back, `await camera.ready()` and then `camera.capture({...options, queue: true})`, in a loop: a queued capture waits in the glasses camera's own queue behind the photo being taken (a tap, without `queue`, waits until the camera is free), and `ready()` resolves once the session has room for another, which is while fewer than 12 of its photos are unreleased with the glasses Wi-Fi up (about one a second) or none over Bluetooth (about one every 4 to 5 seconds, out of Wi-Fi range or when it couldn't connect, at Bluetooth's size, 1280x960 for `size: "auto"`), speeding up again by itself once Wi-Fi is back. It waits while the glasses are disconnected and rejects once the camera closes. Each photo is a capture like `capture()`'s. Release each one once you have it: `ready()` counts the unreleased ones. `camera.close()` stops taking photos at once and resolves once the photos the session handed out are released. A miniapp has one camera open at a time: open it again only after `close()`. Closing the miniapp closes it. It requires CAMERA permission.

`size` defaults to `"auto"`: a size for the link the photo is sent over, which the glasses decide when they send it. Over Bluetooth that is 1280x960 at JPEG quality 60, whatever `compress` says, the largest that arrives in about 2 seconds; over the glasses Wi-Fi link, 2560x1920 (5 MP) as captured. For the full sensor, ask for `"max"`. `"low"` is 640x480, `"medium"` 1280x960, `"high"` 2560x1920 and `"max"` the full sensor, 4032x3024, except that over Bluetooth `"high"` arrives at 1600x1200 and `"max"` at 1920x1440. Glasses from before `auto` take it as `"medium"`. `warmUp` defaults to `"auto"` too, so a default warm-up suits a default photo.

Pass `transferMethod: "ble"` to skip direct Wi-Fi upload and always relay the image through the phone over Bluetooth. The default `"auto"` mode tries direct upload first and falls back to BLE.

### Transcription language convention

Transcription/translation streams use a colon-suffixed wire format: `transcription:en-US`, `translation:en-US:fr-FR`. `session.transcription.on(handler)` subscribes to `transcription:auto` (cloud auto-detects). The detected language is in the payload. A handler on `transcription:auto` receives any `transcription:<lang>` event — wildcard fan-out — so "give me transcripts in whatever language" works without manual wiring. Use `session.transcription.forLanguage(lang | [langs], handler)` to pin specific languages. Pass `{processing}` as the final argument to either method to choose where that listener's speech is transcribed: `"preferCloud"` (default; on-device only while the cloud is unreachable), `"preferLocal"` (on-device while the phone's model runs in the listener's language, otherwise the cloud; `on()` follows the model's language unless `configure({languageHints})` names another), or `"localOnly"` (never the cloud). A listener switches source only during a pause in speech, once both sources have finished with what came before, and each event's `source` is `"cloud"` or `"local"`. Routing is per listener, so other listeners on the same stream keep their own choice. `speaker.speak(text, {processing})` takes the same values. The deprecated `{forceLocal: true}` means `"localOnly"` until 4.0; `processing` wins when both are set.

### Permissions semantics

`session.permissions.has("microphone")` returns whether the manifest declared the permission. Same semantics as cloud SDK v3. **It does NOT report OS-level grant state** — even when `has(...)` returns `true` the user can have denied the OS prompt and your subscriptions will silently receive no events. OS-grant tracking and `request(...)` are deferred and will land additively on the same module.

`PermissionType` is the lowercase canonical union: `"location" | "microphone" | "camera" | "notifications" | "calendar"`. Manifest UPPER_CASE names map onto these (`BACKGROUND_LOCATION` → `location`; `READ_NOTIFICATIONS`, `POST_NOTIFICATIONS` → `notifications`).

## React bindings — `@mentra/miniapp/react`

All hooks share a single session per app, created on first `useSession()` call.

| Hook                      | Returns                                                                                                                 |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `useSession()`            | Shared `MiniappSession`. Auto-calls `connect()` once.                                                                   |
| `useConnected()`          | `boolean` — flips on `ready` / `disconnect`                                                                             |
| `useCapabilities()`       | The current glasses capability profile, or `null`                                                                       |
| `useVisibility()`         | `"foreground" \| "background"`                                                                                          |
| `useColorScheme()`        | `"light" \| "dark"` (host theme)                                                                                        |
| `useSafeArea()`           | `{insets, capsuleMenu, sideColumn}` — pixel insets, the capsule menu's rect, and the side of the screen's status column |
| `useKeyboardInset()`      | `{inset, duration, reported}` — how much of the page the keyboard covers, as the Mentra App on iPhone reports it    |
| `useCapsuleAction()`      | Declares the screen's actions, up to three (Search, Settings, the account): the Mentra App draws them in its capsule   |
| `useHostBack()`           | For a header of your own: declares Back, and is `true` where the Mentra App draws it                                    |
| `useHistoryState()`       | `useState` backed by browser history, so the phone's back gesture undoes each change                                    |
| `useCapsuleHeaderStyle()` | Pre-computed CSS for a header row that aligns with the capsule menu                                                     |

Components:

- `<MentraProvider>` — root provider. Keeps `<html class="dark">` in sync with the host color scheme during render (no FOUC).
- `<MiniappHeader title="…" icon={…} color="…" onBack={…} right={…} />` — the miniapp's header: a band of its colour under the status bar on a phone, a title with its icon on a tile where the screen keeps its status in a column at the side (a foldable's cover screen). `onBack` is a chevron on a phone and the Mentra App's Back button in that column.
- `<MiniappTabs tabs={…} value={…} onChange={…} />` — the miniapp's sections: a bar at the foot of the page on a phone, a rail in the side column.
- `<MiniappColumn width="page" | "button">` — keeps content to a centred column on a wide window: 672 points for a page, 480 for full-width buttons.
- `<CapsuleActionButton />` — for a header of your own: draws the declared action on a Mentra App from before it drew one, and nothing otherwise.

A page declares what its screen has and the Mentra App decides where it goes, so a miniapp never lays out for one device. On a Mentra App that doesn't draw these controls, the components draw them in the page.

## Manifest — `miniapp.json`

```json
{
  "packageName": "com.mentra.example",
  "version": "1.0.0",
  "name": "Live Captions",
  "description": "…",
  "icon": "icon.png",
  "permissions": [{"type": "MICROPHONE", "description": "…"}],
  "hardwareRequirements": [
    {"type": "DISPLAY", "level": "REQUIRED"},
    {"type": "MICROPHONE", "level": "REQUIRED"}
  ]
}
```

- `permissions[].type` ∈ `MICROPHONE | CAMERA | CALENDAR | LOCATION | BACKGROUND_LOCATION | READ_NOTIFICATIONS | POST_NOTIFICATIONS`
- `hardwareRequirements[].type` ∈ `CAMERA | DISPLAY | MICROPHONE | SPEAKER | IMU | BUTTON | LIGHT | WIFI`, `level` ∈ `REQUIRED | OPTIONAL`

The CLI validates the manifest on every `dev`, `release`, and `pack`. Run `mentra-miniapp schema print` for the canonical JSON Schema.

## CLI

The author-facing CLI lives in a sibling package: **[`@mentra/miniapp-cli`](../../../sdk/miniapp-cli/README.md)** (binary: `mentra-miniapp`). Full per-command docs there. Quick map:

| Command                                                        | Purpose                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------ |
| `mentra-miniapp dev`                                           | Hot-reload dev server + QR sideload onto a phone over LAN    |
| `mentra-miniapp release`                                       | Build, pack, and serve a QR to install on a phone            |
| `mentra-miniapp pack`                                          | Validate manifest and zip `dist/` into `<pkg>-<version>.zip` |
| `mentra-miniapp manifest`                                      | Interactive top-level wizard for `miniapp.json`              |
| `mentra-miniapp permission list \| add \| remove [TYPE]`       | Object-verb manifest edits for permissions                   |
| `mentra-miniapp hardware list \| add \| remove [TYPE] [LEVEL]` | Object-verb manifest edits for hardware requirements         |
| `mentra-miniapp schema print`                                  | Print the canonical `miniapp.json` JSON Schema               |

See [the CLI README](../../../sdk/miniapp-cli/README.md) for flags, semantics, and the `miniapp://` URL schemes the QR codes encode.

## Host-injected globals — `window.MentraOS`

The MentraOS app injects this before content loads. Authors generally use the React hooks instead, but the raw shape is:

```ts
{
  packageName, platform, capabilities,
  miniappLocal, miniappDeveloperMode,
  safeAreaInsets: {top, bottom, left, right},
  capsuleMenu: {top, right, bottom, left, width, height},
  colorScheme: "light" | "dark"
}
```

Use `getMentraOSGlobals()` (exported from the package) to read it with the right TypeScript types.

## Transports

Auto-selected by `createTransport(options)`:

- **`PostMessageTransport`** — used inside the MentraOS WebView. `window.ReactNativeWebView.postMessage` outbound, `window` `message` listener inbound.
- **`LocalSocketTransport`** — fallback for laptop browsers. Default endpoint `ws://127.0.0.1:8765`. The in-laptop-browser dev story is currently broken; see the overview doc for status.

Both are exported for advanced uses (forced transport, tests). `MockTransport` is also exported for unit tests.

## Wire protocol

Every message is a `{payload, requestId?}` envelope, JSON over the chosen transport. `requestId` correlates request ↔ response for methods that return a value. Constants live in `@mentra/miniapp/protocol`:

- `MiniappRequestType` — `CONNECT`, `SUBSCRIBE`, etc.
- `MiniappResponseType` — `CONNECT_ACK`, `EVENT`, `REQUEST_RESULT`, `PERMISSIONS_UPDATE`, …
- `MiniappStreamType` — typed names for stream identifiers
- `MiniappErrorCode` — `NOT_CONNECTED`, `PERMISSION_NOT_DECLARED`, …

Full enum listings in [`src/protocol.ts`](./src/protocol.ts).

## Controller pattern (recommended)

Smart-glasses miniapps are **always-on services**. The webview is a UI on top of a continuously-running session. If you tie subscriptions to React component lifecycle, closing or navigating away from a page also stops the glasses behavior — wrong shape for glasses.

**Rule:** user-facing glasses logic lives in a session-scoped controller, instantiated once at module init. React pages read controller-driven state via a store (Zustand recommended) and call imperative methods on the controller for user-triggered actions. They do **not** subscribe to `session.*` directly.

See [`examples/miniapp/src/background/controllers/GlassesController.ts`](../../../examples/miniapp/src/background/controllers/GlassesController.ts) for a worked reference.

**Tester pages exception:** `pages/tester/*` are diagnostic surfaces — by design they inline-subscribe to `session.*` and tear down on unmount. This is the only place where that pattern is acceptable.

## File map

- Runtime: [`src/{session,protocol,envelope,globals}.ts`](./src/), [`src/modules/`](./src/modules/), [`src/transport/`](./src/transport/), [`src/react/`](./src/react/)
- CLI: [`../miniapp-cli/src/`](../../../sdk/miniapp-cli/src/)
- Scaffolder: [`../create-mentra-miniapp/`](../../../sdk/create-mentra-miniapp/)
- Reference miniapp: [`examples/miniapp/`](../../../examples/miniapp/)

Phone Wi-Fi APIs read the phone radio on Android (`true`/`false`); iOS returns `true` when connected to Wi-Fi and `null` otherwise. `requestWifiEnable(reason?)` presents the host prompt and resolves with `{enabled, cancelled}` after returning from system settings. See [Phone Wi-Fi](https://docs.mentra.glass/app-devs/core-concepts/phone#phone-wi-fi) for platform behavior and cancellation.

## Calling identity

Use `await session.meeting.getIdentity()` before showing a meeting join/create
confirmation. It returns `identityMode: "teams-user" | "guest"`, an optional
`account: {displayName?, email?}` for the selected Entra account, and a guest
reason (`no-entra-identity`, `teams-license-unavailable`, or `legacy-credential`).
A successful `teams-user` result means Microsoft accepted Teams calling eligibility;
it is not a general M365 subscription lookup or a guarantee of organizer permissions.

The host obtains credentials from its Runtime and returns only identity metadata.
No meeting is created or joined. Identity, consent, and network failures reject;
do not turn them into guest mode. Older hosts reject with an update message.
Consumer deployments retain their miniapp-supplied guest credentials. Callers may
cache this metadata for the current miniapp session and retry failed lookups
explicitly; create/join still revalidate against current auth.
