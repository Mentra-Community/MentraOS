# Bluetooth SDK migration

Public API changes in `@mentra/bluetooth-sdk`, for apps upgrading from an earlier release.

## Unreleased: Mentra Live 2 rejects values it can't do

- A photo, video, warm-up, camera light, LED, IMU or camera setting value that Mentra Live 2 can't do is rejected with `invalid_parameters` and a message naming what is accepted. The SDK no longer replaces it on the way. Mentra Live is unchanged.
- `rgb_led_control_response` errors carry the glasses' reason as `errorMessage`.
- Kotlin and Swift: `VideoRecordingRequest`'s `width`, `height` and `fps` are optional; `null` (`nil`), not `0`, leaves them to the glasses.

## Unreleased: Voice Activity Detection strictness and the mic pickup mode

- New: `setVoiceActivityDetectionStrictness("low" | "medium" | "high")`, for Mentra Live 2. Voice Activity Detection stays off by default, and `medium` is what it did before.
- New: `setMicPickupMode("voice_isolation" | "everywhere")`, for Mentra Live 2. It rejects with `unsupported` until the glasses' firmware has the modes; none released so far does.
- The same in Kotlin and Swift, with the enums `VoiceActivityDetectionStrictness` and `MicPickupMode`.

## Unreleased: wear state, wear settings and the unworn power-off time

- New: `getWearStatus()` and the `wear_state` event give `{state: "worn" | "not_worn" | "unknown", changedAt?}`; the connected glasses status has `wearState`. New: `getWearSettings()` and the `wear_settings` event give `{wearDetectionEnabled, unwornPowerOffEnabled, unwornPowerOffTimeoutMs, supported: {wearSensor, unwornPowerOffTimeout}}`. New: `setUnwornPowerOffTimeout(ms)` (60,000 to 86,400,000), saved on the glasses and not replayed on connect. The same in Kotlin (`getWearStatus`, `getWearSettings`, `suspend setUnwornPowerOffTimeout`, `MentraBluetoothSdkListener.onWearStateChanged` / `onWearSettingsChanged`) and Swift (`getWearStatus`, `getWearSettings`, `setUnwornPowerOffTimeout`, `BluetoothEvent.wearState` / `.wearSettings`).
- The SDK's internal wear event, which carried the glasses' raw report (`{type: "wear_state", worn, enabled, ...}`), is renamed `wear_diagnostics`, and its type `WearStateEvent` is now `WearDiagnosticsEvent`. The name `wear_state` now belongs to the public event above, with the new `WearStatus` payload. Anything that listened for the old payload under `wear_state`, through `onRawEvent` on Android, `BluetoothEvent.raw` on iOS or the module's raw events in React Native, has to listen for `wear_diagnostics` instead, or better, move to `wear_state` / `getWearStatus()`.
- Swift: `GlassesRuntimeState.connected` has a new associated value, `wearState`, and `BluetoothEvent` has the new cases `.wearState` and `.wearSettings`. Exhaustive `switch` statements over either need updating. `GlassesRuntimeState.wearState` reads the value without a pattern.
- Kotlin: `GlassesRuntimeState.Connected` and `GlassesStatus` gain `wearState`, and `MentraBluetoothSdkListener` gains two methods with default bodies.

## `3.6.0`: wear detection and the unworn power-off are two settings

- `setAutoPowerOffEnabled` is removed, in TypeScript, Kotlin and Swift. It set one Mentra Live switch that both detected wear and powered the glasses off after 20 minutes unworn.
- Use `setWearDetectionEnabled` (on by default: the put-on sound, taps and swipes ignored while unworn, media paused on removal and resumed on put-on, calls moved to the phone) and `setUnwornPowerOffEnabled` (off by default: the 20-minute power-off). An app that called `setAutoPowerOffEnabled(false)` to keep the glasses on needs nothing now; one that wants them to power off calls `setUnwornPowerOffEnabled(true)`.
- On Mentra Live firmware without the power-off as its own switch, the SDK turns wear detection on only when both are on.

## `3.5.0`: `link` replaces the hotspot API (React Native)

- The SDK owns the glasses Wi-Fi link (the fast link): it picks the radio (Wi-Fi Direct on Android with glasses that support it, the glasses' hotspot otherwise), joins it, shares it with the SDK's other users and brings it back after the glasses restart.
- Removed from `@mentra/bluetooth-sdk`: `setHotspotState`, the `hotspot_status_change` and `hotspot_error` events, `isEnabledHotspotStatus`, the `HotspotStatus`, `EnabledHotspotStatus`, `HotspotStatusChangeEvent` and `HotspotErrorEvent` types, and `hotspot` in the glasses status. Apps no longer join the glasses' network themselves.
- Use `BluetoothSdk.link`: `link.state` is `{glasses: "connected" | "disconnected", fast: "up" | "down"}`, `link.onChange(handler)` hears it change, and `link.openFast()` / `link.closeFast()` hold and give back the fast link. While it is up, `capturePhoto(o).photo()` and `takePhoto` fetch the full photo over it; otherwise over Bluetooth.
- New: `BluetoothSdk.openCamera(options)` opens a camera session, which holds the fast link and keeps the camera warm from open to `close()`. `session.capture(options)` takes one photo; with `queue: true` it waits in the glasses camera's queue, and `session.ready()` resolves once the session has room for another, so a loop of the two takes photos back to back, over Bluetooth one at a time while the fast link is down.
- `@mentra/bluetooth-sdk/ota-transport`'s `otaLocalNetwork` keeps only `isAvailable` and `getNetworkDiagnostics`: joining the glasses' network (`connect`, `connectWifiDirect`, `wifiDirectAvailable`, `disconnect`, `onNetworkLost`) and requests over it (`request`, `download`, `cancel`, `onDownloadProgress`) belong to the SDK's glasses Wi-Fi service.
- The Kotlin and Swift SDKs are unchanged.

## `3.4.0`: `unpair()` replaces `clearDefaultDevice()`

- `clearDefaultDevice()` is removed, in TypeScript, Kotlin and Swift. It forgot the saved default device but left the phone bonded with the glasses, so the next pairing skipped pairing mode.
- Use `unpair()`: it disconnects, forgets the default device and, on Mentra Live, removes the phone's Bluetooth bond, so pairing again starts from pairing mode. `forget()` is unchanged.

## `3.3.0`: Mentra Live pairing state

This covers the public pairing API change in `3.3.0`, for apps upgrading from `3.2`.

### Version

The SDK version is `package.json` `"version"`. The iOS podspec (`ios/MentraBluetoothSDK.podspec`) and the Android Gradle module (`android/build.gradle`) read that same value. Swift package metadata is injected from it at pack time.

This repository keeps the Bluetooth SDK version aligned with the matching Mentra Live software release. It does not cut an independent major for a breaking SDK change. The break below shipped in `3.3.0`. Apps on `3.2.1` pick it up by moving to `3.3.0` or later.

### Removed

- `confirmReplaceOwner()` is removed.
- The `confirm_replace_owner_result` event and its types are removed.
- `owner_replaced` is deprecated and is never emitted. Remove listeners. Use `pairing_state_changed` or `GlassesStatus.pairingState`.
- `pairing_info` no longer includes `awaiting_confirm` or `retained_owner_link`.

### Added

`GlassesStatus.pairingState` (absent on models other than Mentra Live):

```ts
type MentraLivePairingState =
  | {state: "normal"}
  | {state: "pairing_mode"; windowId: number; endsAtMs: number}
  | {state: "pairing_rejected"}
```

| State | What to do |
| --- | --- |
| `normal` | Automatic reconnect is allowed. |
| `pairing_mode` | A pairing window is open. Leave reconnect paused until `endsAtMs`. That timestamp is the window plus a 30-second margin. `windowId` identifies the window and survives a cold start. |
| `pairing_rejected` | The glasses no longer accept this phone (another phone paired, or repeated authentication rejections on secure-pairing firmware). Reconnect has stopped. Show **Pair Again**. This clears only after a successful explicit `connect()` / `connectDefault()`, or after `forget()`. |

`useMentraBluetooth().glasses` does not include `pairingState`. Read `getGlassesStatus()`, `subscribeGlassesStatus()`, or the `pairing_state_changed` event (`{state: MentraLivePairingState}`).

`GlassesStatus.audioSetup` (every model) says whether the user has to do anything for glasses audio:

```ts
type GlassesAudioSetupState =
  | {state: "idle"}
  | {state: "not_applicable"}
  | {state: "connecting"}
  | {state: "connected"}
  | {state: "needs_user"; action: "connect_in_settings"}
```

Render `needs_user` as a step that sends the user to Settings > Bluetooth, and treat `connected` and `not_applicable` as done. The SDK owns the waits (on iPhone: up to 8 seconds after a pair on firmware with `auto_audio`, none on older firmware, 10 seconds after a reconnect). Remove any app-side audio timers or `pairing_info.auto_audio` checks. Changes also arrive as `audio_setup_changed` (`{state: GlassesAudioSetupState}`).

Other additions:

- `entering_pairing_mode` includes `window_id` (same window as `pairingState.windowId`).
- `pairing_mode_ended` fires when the glasses close the window and this phone is still accepted. `reason` is `"paired"`, `"cancelled"`, or `"timeout"`. Optional `window_id`. The previous phone does not get this event when another phone pairs; it moves to `pairing_rejected`.
- `pairing_info.auto_audio` is true when the glasses derive Classic audio from the LE pair (CTKD). The SDK already uses it for `audioSetup`.
- `pair_failure.code` may be `"ios_forget_pairing"`: iOS holds a stale Bluetooth pairing for these glasses during an explicit attempt. The user must open Settings > Bluetooth, choose Forget This Device, then pair again. On Android and iOS native apps this arrives as the pairing-failure error's `failureCode`.

### Behavior

On supported Mentra Live firmware, three presses of the power button open one 120-second pairing window. The glasses speak a 4-character code. Three presses again cancel the window. After a timeout or a cancel, the phone that was already paired reconnects automatically. If another phone pairs, that previous phone gets `pairing_rejected`. Pairing readiness needs no app-side `pairing_info` wait: the SDK reports the glasses ready only after secure firmware commits the bond, and treats glasses that send no `pairing_info` within 5 seconds as older firmware.

User-facing sample copy should say "Pair Again". Do not say "owner" in that copy. API fields such as `owner_retained`, `owner_committed`, and `ownership_transfer` are unchanged identifiers on `entering_pairing_mode` and `pairing_info`.
