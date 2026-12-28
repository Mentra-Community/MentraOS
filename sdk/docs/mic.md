# `session.mic`

Low-level audio-input subscriptions for miniapps. Houses raw audio chunks
and voice-activity detection (VAD), plus imperative controls for glasses-side
microphone gates (VAD and the loudness "Barrier"). Mirrors cloud SDK v3's
`MicManager` naming for the listen APIs.

Transcription and translation are **not** on this module — they live at
`session.transcription` and `session.translation` so authors don't have to
mentally model "transcription is a microphone thing." Audio _output_ (TTS,
file playback) lives on `session.speaker`.

> Before the v3-alignment round this module was called `MicrophoneModule` /
> `session.microphone`.

Source: [mobile/modules/miniapp/src/modules/mic.ts](../../mobile/modules/miniapp/src/modules/mic.ts)

---

## Quick start

```ts
import {MiniappSession, createTransport} from "@mentra/miniapp"

const session = new MiniappSession({transport: createTransport()})
await session.connect()

const unsubVad = session.mic.onVoiceActivity((data) => {
  console.log(data.status ? "speaking" : "silent")
})

const unsubAudio = session.mic.onAudioChunk((data) => {
  // data.data is base64-encoded PCM or LC3 depending on phone's mic mode
  decodeAndProcess(data.data, data.format, data.sampleRate)
})

// Optional Mentra Live hardware preferences. The subscription above works
// independently. A raw PCM consumer keeps the hardware VAD gate off.
await session.mic.setVoiceActivityDetectionEnabled(true)
await session.mic.setLoudnessGateEnabled(true)

// later — either tear down individually:
unsubVad()
unsubAudio()
// …or tear down everything this module owns at once:
session.mic.stop()
```

---

## Manifest

Mic subscriptions and gate setters require `MICROPHONE` in the miniapp
manifest. Without it, the phone runtime rejects every subscribe / set call on
this module with `PERMISSION_NOT_DECLARED`.

```json
{
  "permissions": ["MICROPHONE"]
}
```

---

## API

### `hasPermission` — `boolean`

True iff `MICROPHONE` is declared in the miniapp's manifest. Synchronous;
reads the cached manifest record populated at `CONNECT_ACK`.

```ts
if (!session.mic.hasPermission) {
  // mic subscriptions / gate setters will be rejected by the phone runtime
}
```

---

### `onVoiceActivity(handler)` — `UnsubscribeFn`

The phone runs voice activity detection while a miniapp subscribes. The
handler receives speech transitions, so you can detect the end of a turn even
when PCM chunks keep arriving. Subscribe directly. Calling
`setVoiceActivityDetectionEnabled(true)` is unnecessary for these events.
A gap in microphone audio also counts as silence.

**Handler signature:** `(data: VadData) => void`

```ts
interface VadData {
  /** True while the user is speaking (voice detected), false when silent. */
  status: boolean
  /** Time already silent at the transition, or zero when speech starts. */
  silentForMs?: number
  /** Unix time of the transition in milliseconds, when reported by the host. */
  timestamp?: number
}
```

**Returns:** `UnsubscribeFn` — call to detach. The returned unsubscribe is
tracked by the module so `stop()` can tear it down too.

---

### `onAudioChunk(handler)` — `UnsubscribeFn`

Subscribes to raw audio chunks. Format depends on the phone's mic mode (PCM
or LC3, base64-encoded).

**Handler signature:** `(data: AudioChunkData) => void`

```ts
interface AudioChunkData {
  /** PCM or LC3, base64-encoded. Format depends on phone's mic mode. */
  data: string
  sampleRate?: number
  format?: string
}
```

**Returns:** `UnsubscribeFn` — call to detach. The returned unsubscribe is
tracked by the module so `stop()` can tear it down too.

---

### `setVoiceActivityDetectionEnabled(enabled)` — `Promise<void>`

Request glasses-side voice activity detection (GX8002) for this miniapp's
lifetime. Enabling is subject to the user's **Allow voice activity detection**
setting and continuous-audio requirements from other consumers. When the user
turns that setting off, a miniapp cannot enable VAD. When it is on, miniapps can
request VAD, but raw-audio consumers such as Recorder still keep it disabled.
The request is released when the miniapp disconnects.

A resolved promise means the host accepted the request. For example, if a
miniapp is consuming raw PCM, the request can resolve while the hardware
gate stays off. To find speech boundaries use `onVoiceActivity` above.
The phone detector and the glasses gate have separate lifetimes.

When VAD is disabled, mic gating falls back to the loudness gate only (if
that gate is enabled). With VAD disabled and the loudness gate enabled, Mentra
Live keeps sending audio frames but represents quiet input as silence. Mentra
Live only today; other models no-op.

**Requires:** `MICROPHONE` in the miniapp manifest.

```ts
await session.mic.setVoiceActivityDetectionEnabled(false)
```

---

### `setLoudnessGateEnabled(enabled)` — `Promise<void>`

Temporarily override the center-mic loudness gate ("Barrier") for this
miniapp's lifetime. It blocks quiet / self-talk audio independent of VAD. The
Mentra App's configured value is restored when the miniapp disconnects.
Mentra Live only today; other models no-op.

**Requires:** `MICROPHONE` in the miniapp manifest.

```ts
await session.mic.setLoudnessGateEnabled(false)
```

---

### `stop()` — `void`

Tears down every subscription this module owns in one shot. Useful when a
component is unmounting and wants to free everything without tracking
individual unsubscribe functions.

Does **not** release glasses-side VAD / loudness-gate overrides. Those
overrides belong to the miniapp session rather than its subscriptions and are
released when the miniapp disconnects.

**Side effects:**

- Invokes every tracked unsubscribe; errors from individual unsubs are
  swallowed.
- Clears the module's internal tracking set.

Calling an individually-returned `UnsubscribeFn` after `stop()` is safe — it
becomes a no-op.

---

## Errors

| Code                      | Where                                               | Meaning                                     |
| ------------------------- | --------------------------------------------------- | ------------------------------------------- |
| `INVALID_ARGUMENT`        | Phone-side rejection of a gate setter               | `enabled` was not a boolean.                |
| `PERMISSION_NOT_DECLARED` | Phone-side rejection of `SUBSCRIBE` or gate setters | `MICROPHONE` missing from miniapp manifest. |
| `INTERNAL`                | Phone-side rejection of a gate setter               | Native Bluetooth / settings apply failed.   |

Subscribe permission gating happens at the phone runtime when the `SUBSCRIBE`
is processed. Gate setters reject with the same code when the manifest is
missing `MICROPHONE`.

---

## Wire-level reference

For host implementors — this module has stream subscriptions plus two
imperative setters.

| Subscribe / call                   | Stream / request type                                                     | Payload              |
| ---------------------------------- | ------------------------------------------------------------------------- | -------------------- |
| `onVoiceActivity`                  | `VAD`                                                                     | `VadData`            |
| `onAudioChunk`                     | `AUDIO_CHUNK`                                                             | `AudioChunkData`     |
| `setVoiceActivityDetectionEnabled` | `MIC_SET_VAD_ENABLED` (`miniapp_mic_set_vad_enabled`)                     | `{enabled: boolean}` |
| `setLoudnessGateEnabled`           | `MIC_SET_LOUDNESS_GATE_ENABLED` (`miniapp_mic_set_loudness_gate_enabled`) | `{enabled: boolean}` |

---

## Tests

See [mobile/modules/miniapp/src/modules/mic.test.ts](../../mobile/modules/miniapp/src/modules/mic.test.ts).
