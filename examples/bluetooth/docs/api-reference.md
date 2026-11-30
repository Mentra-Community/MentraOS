# API Reference

The Mentra Bluetooth SDK exposes the same core glasses lifecycle across Android, iOS, and React Native:

- Scan for a supported glasses model.
- Connect to a discovered `Device` or an app-restored default device.
- Read typed lifecycle state through the public surface for your platform.
- Subscribe to typed events.
- Send display, camera, stream, audio, Wi-Fi, hotspot, LED, and settings commands where supported by the connected model.

## Packages And Imports

| Platform | Install package | Import |
| --- | --- | --- |
| Android | `com.mentraglass:bluetooth-sdk` | `import com.mentra.bluetoothsdk.*` |
| iOS | `MentraBluetoothSDK` Swift package | `import MentraBluetoothSDK` |
| React Native / Expo | `@mentra/bluetooth-sdk` | `import BluetoothSdk, {DeviceModels} from '@mentra/bluetooth-sdk'` |
| React Native hooks | `@mentra/bluetooth-sdk` | `import {useMentraBluetooth} from '@mentra/bluetooth-sdk/react'` |
| React Native OTA debugging | `@mentra/bluetooth-sdk` | `import {getOtaVersionUrl, setOtaVersionUrl} from '@mentra/bluetooth-sdk/debug'` |

Only documented imports are part of the supported app developer API. Undocumented package subpaths or symbols with a leading underscore can change without notice.

## Lifecycle

Android:

```kotlin
val sdk = MentraBluetoothSdk.create(
    context = applicationContext,
    config = MentraBluetoothSdkConfig(),
    listener = listener,
)

sdk.close()
```

iOS:

```swift
let sdk = MentraBluetoothSDK(configuration: .default)
sdk.delegate = delegate

sdk.invalidate()
```

React Native:

```tsx
import {useBluetoothEvent, useMentraBluetooth} from '@mentra/bluetooth-sdk/react';

function DeviceScreen() {
  const mentra = useMentraBluetooth();
  useBluetoothEvent('button_press', (event) => {
    console.log(event.buttonId, event.pressType);
  });

  console.log(mentra.glasses.connection.state);
}
```

Keep one SDK instance per active app session. The SDK owns Bluetooth connection state, native event delivery, and cleanup. Your app owns user identity, UI state, and whether a default device record is persisted across app restarts.

## Permissions

Your app owns user-facing permission prompts and copy. Request Bluetooth permission before scanning and microphone permission before enabling audio or transcription features.

Android apps commonly need:

```xml
<uses-permission android:name="android.permission.BLUETOOTH_SCAN" />
<uses-permission android:name="android.permission.BLUETOOTH_CONNECT" />
<uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />
<uses-permission android:name="android.permission.RECORD_AUDIO" />
<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
```

Some Android 12+ devices still require runtime location permission and Location services before BLE scan callbacks arrive, even when Nearby Devices permissions are granted.

iOS apps commonly need:

```xml
<key>NSBluetoothAlwaysUsageDescription</key>
<string>This app connects to your smart glasses over Bluetooth.</string>
<key>NSMicrophoneUsageDescription</key>
<string>This app uses the microphone when you enable audio features.</string>
```

Expo apps configure those permissions in `app.json`; see `react-native/app.json`.

## Connection

Android:

```kotlin
val devices = mutableListOf<Device>()
val scanSession = sdk.scan(DeviceModel.MENTRA_LIVE, timeoutMs = 10_000) { nextDevices ->
    devices.clear()
    devices.addAll(nextDevices)
    renderDevicePicker(nextDevices)
}
scanSession.stop()

val device = chooseDevice(devices)
sdk.connect(device)
sdk.setDefaultDevice(device)
val defaultDevice = sdk.getDefaultDevice()
sdk.connectDefault()

sdk.cancelConnectionAttempt()
sdk.disconnect()
sdk.forget()
sdk.unpair() // suspend
```

iOS:

```swift
var devices: [Device] = []
let scanSession = try sdk.scan(model: .mentraLive, timeout: 10) { nextDevices in
    devices = nextDevices
    renderDevicePicker(nextDevices)
}
scanSession.stop()

let device = chooseDevice(devices)
try sdk.connect(to: device)
sdk.setDefaultDevice(device)
let defaultDevice = sdk.getDefaultDevice()
try sdk.connectDefault()

sdk.cancelConnectionAttempt()
sdk.disconnect()
sdk.forget()
try await sdk.unpair()
```

React Native:

```ts
import {DeviceModels} from '@mentra/bluetooth-sdk';

const devices = await BluetoothSdk.scan(DeviceModels.MentraLive, {
  timeoutMs: 10_000,
  onResults: (nextDevices) => renderDevicePicker(nextDevices),
});

const device = await chooseDevice(devices);
await BluetoothSdk.connect(device);

await BluetoothSdk.setDefaultDevice(device);
const defaultDevice = await BluetoothSdk.getDefaultDevice();
await BluetoothSdk.connectDefault();

await BluetoothSdk.cancelConnectionAttempt();
await BluetoothSdk.disconnect();
await BluetoothSdk.forget();
await BluetoothSdk.unpair();
```

Use `scan()` for user-facing device pickers. The progressive result callback is for UI: render the current nearby-device list every time it changes while Bluetooth is still scanning. The returned final result is for control flow: after the timeout/completion, choose a device from the last list and connect. In multi-device environments, do not auto-connect to the first nearby glasses; present an explicit picker.

Prefer connecting to a `Device` returned by SDK scan callbacks. If your app wants `connectDefault()` to work after restart, persist a small default-device record in app storage and restore it with `setDefaultDevice()` before calling `connectDefault()`.

`Device.id` is the stable app-facing key for a scan result, within the limits of the platform identifier available to the SDK. Use it as a list key, selected-device key, and persisted default-device key. Do not parse `id` for model, name, or address information; use the typed fields instead. Android commonly uses a Bluetooth address when available, iOS commonly uses a CoreBluetooth identifier when available, and the SDK falls back to `model:name` when no platform identifier is available.

`Device.rssi` is optional. A device can appear in scan results before the platform reports RSSI, so picker UI should handle `undefined` and avoid reordering rows just because RSSI metadata arrives later.

## Status

Android:

```kotlin
val state = sdk.getState()
val glasses = sdk.getGlasses()
val sdkState = sdk.getSdkState()
val scan = sdk.getScanState()
```

iOS:

```swift
let state = sdk.state
let glasses = sdk.glasses
let sdkState = sdk.sdkState
let scan = sdk.scanState
```

React Native:

```ts
import {useMentraBluetooth} from '@mentra/bluetooth-sdk/react';

const mentra = useMentraBluetooth();
```

Status snapshots are safe to read at any time. For continuous subsystems, keep UI state derived from status callbacks or hook state. Request/response commands document their exact promise resolution and error criteria below.

Public status is grouped the same way across platforms:

| Field | Meaning |
| --- | --- |
| `glasses` | Connected-glasses runtime state. Includes connection/readiness, connected device identity, battery, firmware, Wi-Fi, hotspot (Android and iOS only), and signal metadata when connected. |
| `sdk` | Phone-side SDK runtime state. Includes default device, gallery mode, microphone route, mic ranking, Wi-Fi scan results, scan activity, system mic availability, other Bluetooth audio status, and recent SDK log lines. |
| `scan` | User-facing scan state. Includes whether a scan is active, whether controller scanning is active, and the stable-order discovered `Device[]` list. |

Native Android exposes `GlassesRuntimeState` as `Connected` or `Disconnected`. Native iOS exposes `GlassesRuntimeState` as `.connected(...)` or `.disconnected(...)`. Use the grouped native state for app UI.

React Native exposes `mentra.glasses.connection` through `useMentraBluetooth()`:

```ts
type GlassesConnectionStatus =
  | {state: 'disconnected'}
  | {state: 'scanning'}
  | {state: 'connecting'}
  | {state: 'bonding'}
  | {state: 'connected'; fullyBooted: boolean};
```

Use `mentra.glasses.connection.state` for link-layer progress. `fullyBooted` only exists on the connected state, so impossible states like `{state: 'disconnected', fullyBooted: true}` are not representable in TypeScript. Use `isConnectedGlassesConnectionStatus()`, `isReadyGlassesConnectionStatus()`, and `isBusyGlassesConnectionStatus()` when you want named readiness checks.

Use `glasses.connected` / `mentra.glasses.connected` before reading connected-only fields. Native Android uses `GlassesRuntimeState.Connected`; native iOS uses `GlassesRuntimeState.connected(...)`; React Native exposes `mentra.glasses` with the same grouped concepts in React-friendly objects.

## React Native Public Surface

These are the supported React Native app developer entrypoints:

| Area | Methods |
| --- | --- |
| Status and subscriptions | `useMentraBluetooth`, `useBluetoothScan`, and `useBluetoothEvent` for React components; `addListener` is available as the lower-level non-React subscription API |
| Default device | `getDefaultDevice`, `setDefaultDevice` |
| Connection | `scan`, `startScan`, `stopScan`, `connect`, `connectDefault`, `cancelConnectionAttempt`, `disconnect`, `forget`, `unpair` |
| Display | `displayText`, `clearDisplay`, `showDashboard`, `setDashboardPosition`, `setHeadUpAngle`, `setScreenDisabled` |
| Wi-Fi | `requestWifiScan`, `sendWifiCredentials`, `forgetWifiNetwork` |
| Links and camera sessions | `link.state`, `link.onChange`, `link.openFast`, `link.closeFast`, `openCamera` |
| Camera and gallery | `capturePhoto`, `takePhoto`, `uploadPhoto`, `queryGalleryStatus`, `setGalleryModeEnabled`, `setPhotoCaptureDefaults`, `setVideoRecordingDefaults`, `setMaxVideoRecordingDuration`, `setCameraFov`, `startVideoRecording`, `stopVideoRecording` |
| Streaming | `startStream`, `stopStream` |
| Audio | `setMicState`, `setPreferredMic`, `setVoiceActivityDetectionEnabled`, `setOwnAppAudioPlaying`, `getGlassesMediaVolume`, `setGlassesMediaVolume` |
| LED, version, and OTA | `rgbLedControl`, `requestVersionInfo`, `checkForOtaUpdate`, `startOtaUpdate`, `retryOtaVersionCheck` |

React Native helper exports include `DeviceModels`, `isConnectedGlassesConnectionStatus`, `isReadyGlassesConnectionStatus`, `isBusyGlassesConnectionStatus`, and `isConnectedWifiStatus`. The React subpath exports `useMentraBluetooth`, `useBluetoothScan`, and `useBluetoothEvent`.

For React Native status UI, use `useMentraBluetooth()` from `@mentra/bluetooth-sdk/react`. It returns `mentra.glasses`, `mentra.sdk`, and `mentra.scan` for connection, battery, Wi-Fi, scan, and SDK runtime state. It has no hotspot state: the React Native SDK runs the glasses Wi-Fi link itself.

### Version Fields

Call `requestVersionInfo()` after connection when your app wants the glasses to refresh version metadata. The method resolves with the updated version metadata from the ASG response path; updated values also arrive through the normal status callback and are available in the next status snapshot.

| Field | Meaning |
| --- | --- |
| `fwVersion` / `firmwareVersion` | Generic glasses firmware version when the connected model reports one. |
| `deviceFirmwareVersion` | Device firmware version for models that report device info as a structured payload. |
| `leftFirmwareVersion` / `rightFirmwareVersion` | Per-side firmware versions for glasses that report left/right firmware separately. |
| `besFirmwareVersion` | Mentra Live BES firmware version. |
| `mtkFirmwareVersion` | Mentra Live MTK/system OTA firmware version. |
| `appVersion` | Glasses-side companion app version. On Mentra Live this is the ASG client APK version, not firmware. |
| `androidVersion` | Android OS version on Android-based glasses. This is not firmware. |

Different glasses models expose different version fields, so apps should prefer the generic firmware field when present, then fall back to model-specific firmware fields. Keep app and OS versions visibly labeled as app/OS versions.

## OTA Updates

Mentra Live OTA is owned by the glasses firmware. The SDK exposes the same command and event semantics used by the MentraOS app, so host apps can check availability, ask the user before starting an update, and render progress without inventing a separate protocol.

| Method | Glasses command | Use |
| --- | --- | --- |
| `checkForOtaUpdate()` | `ota_query_status` | Ask connected Mentra Live glasses to report update availability or current progress. Resolves with the ASG query result. |
| `startOtaUpdate()` | `ota_start` | Start OTA after your app presents the available update and the user accepts it. Resolves with the ASG start ack. |
| `retryOtaVersionCheck()` | `ota_retry_version_check` | Re-run the glasses-side version check after fixing a known clock-skew or TLS failure. Resolves with the same query result shape as `checkForOtaUpdate()`. |

Use the returned query/start values for one-shot UI. Keep `ota_status` listeners/delegates for install progress and terminal `complete` / `failed` state.

OTA requires Mentra Live glasses firmware that supports the ASG OTA protocol and network access from the glasses. During install, normal BLE traffic can be interrupted and the glasses may restart; keep the app connected and avoid sending unrelated commands until the OTA status is `complete` or `failed`.

### Override The OTA Version URL (React Native)

The React Native debug entrypoint lets development and staging builds point OTA availability checks at a different version-manifest URL. Production apps should normally use the SDK's default URL.

```ts
import BluetoothSdk from '@mentra/bluetooth-sdk';
import {getOtaVersionUrl, setOtaVersionUrl} from '@mentra/bluetooth-sdk/debug';

setOtaVersionUrl('https://staging.example.com/firmware/version.json');

console.log('OTA version URL:', getOtaVersionUrl());
const updateAvailable = await BluetoothSdk.checkForOtaUpdate();
```

| Method | Returns | Use |
| --- | --- | --- |
| `setOtaVersionUrl(otaVersionUrl)` | `void` | Set the HTTP or HTTPS version-manifest URL used by subsequent OTA availability checks. The SDK rejects invalid or non-HTTP(S) URLs. |
| `getOtaVersionUrl()` | `string` | Read the currently configured override, or the SDK's default version-manifest URL when no override has been set. |

Set the override before calling `checkForOtaUpdate()`. The override applies to the current SDK session and is not an app setting; if a development build needs it after restart, configure it again during app startup. Do not import these helpers from the main `@mentra/bluetooth-sdk` entrypoint.

## Display

Mentra Live does not have a display. Use these APIs only on display-equipped models such as G2.

Android:

```kotlin
sdk.displayText(text = "Pickup at gate B12", x = 0, y = 0, size = 24)
sdk.clearDisplay()
sdk.showDashboard()
```

iOS:

```swift
try await sdk.displayText("Pickup at gate B12", x: 0, y: 0, size: 24)
try await sdk.clearDisplay()
sdk.showDashboard()
```

React Native:

```ts
await BluetoothSdk.displayText('Pickup at gate B12', 0, 0, 24);
await BluetoothSdk.clearDisplay();
await BluetoothSdk.showDashboard();
```

Use `displayText` for normal glanceable UI on display-equipped models. Use `displayEvent` only for advanced display payloads that require lower-level rendering control.

## Hardware Settings

Android:

```kotlin
sdk.setBrightness(level = 60)
sdk.setBrightness(level = 60, autoMode = false)
sdk.setAutoBrightness(enabled = true)
sdk.setDashboardPosition(height = 4, depth = 6)
sdk.setHeadUpAngle(angleDegrees = 20)
sdk.setScreenDisabled(false)
sdk.setGalleryModeEnabled(true)
sdk.setPhotoCaptureDefaults(PhotoCaptureDefaults(size = PhotoSize.MEDIUM))
sdk.setVideoRecordingDefaults(VideoRecordingDefaults(width = 1280, height = 720, fps = 30))
sdk.setMaxVideoRecordingDuration(minutes = 3)
val cameraFov = sdk.setCameraFov(CameraFov(fov = 102, roiPosition = CameraRoiPosition.CENTER))
println("Camera FOV applied at ${cameraFov.fov}°")
```

iOS:

```swift
try await sdk.setBrightness(60)
try await sdk.setBrightness(60, autoMode: false)
try await sdk.setAutoBrightness(enabled: true)
try await sdk.setDashboardPosition(height: 4, depth: 6)
try await sdk.setHeadUpAngle(20)
try await sdk.setScreenDisabled(false)
try await sdk.setGalleryModeEnabled(true)
try await sdk.setPhotoCaptureDefaults(PhotoCaptureDefaults(size: .medium))
try await sdk.setVideoRecordingDefaults(VideoRecordingDefaults(width: 1280, height: 720, fps: 30))
try await sdk.setMaxVideoRecordingDuration(minutes: 3)
let cameraFov = try await sdk.setCameraFov(CameraFov(fov: 102, roiPosition: .center))
print("Camera FOV applied at \(cameraFov.fov)°")
```

React Native:

```ts
await BluetoothSdk.setBrightness(60, false);
await BluetoothSdk.setAutoBrightness(true);
await BluetoothSdk.setDashboardPosition(4, 6);
await BluetoothSdk.setHeadUpAngle(20);
await BluetoothSdk.setScreenDisabled(false);
await BluetoothSdk.setGalleryModeEnabled(true);
await BluetoothSdk.setGalleryModeEnabled(false);
await BluetoothSdk.setPhotoCaptureDefaults({size: 'medium'});
await BluetoothSdk.setVideoRecordingDefaults({width: 1280, height: 720, fps: 30});
await BluetoothSdk.setMaxVideoRecordingDuration(3);
const cameraFov = await BluetoothSdk.setCameraFov({fov: 102, roiPosition: 'center'});
console.log(`Camera FOV applied at ${cameraFov.fov}°`);
```

Mentra Live gallery mode controls right-action-button capture. When gallery mode is enabled, a short press takes a photo, a long press starts video recording, and a short press stops the active video recording. `setGalleryModeEnabled(true)` enables local button capture; `setGalleryModeEnabled(false)` reports button and touch events to the host app without triggering local gallery capture while the glasses are connected. Button presses are always reported as SDK events.

`setCameraFov` accepts FOV degrees from 62 to 118 and ROI position `"center"`, `"bottom"`, or `"top"` on React Native, `CameraRoiPosition` on Android, and `CameraRoiPosition` on iOS. React Native also accepts `{preset: "narrow" | "standard" | "wide"}`. On Mentra Live, applying FOV/ROI restarts the camera; the returned `CameraFovResult` resolves from the ASG client only after the glasses report that the hardware setting was applied, and the promise rejects on glasses-side error or if the hardware-applied acknowledgement does not arrive. Raw `settings_ack` events are still available for listeners.

## RGB LED

Android:

```kotlin
val ledAck = sdk.rgbLedControl(
    RgbLedRequest(
        requestId = "led-${System.currentTimeMillis()}",
        packageName = "com.example.assistant",
        action = RgbLedAction.ON,
        color = RgbLedColor.GREEN,
        ontime = 500,
        offtime = 500,
        count = 3,
    )
)
println("RGB LED acknowledged: ${ledAck.requestId}")
```

iOS:

```swift
let ledAck = try await sdk.rgbLedControl(
    RgbLedRequest(
        requestId: "led-\(Date().timeIntervalSince1970)",
        packageName: "com.example.assistant",
        action: .on,
        color: .green,
        ontime: 500,
        offtime: 500,
        count: 3
    )
)
print("RGB LED acknowledged: \(ledAck.requestId)")
```

React Native:

```ts
const ledAck = await BluetoothSdk.rgbLedControl(
  `led-${Date.now()}`,
  'com.example.assistant',
  'on',
  'green',
  500,
  500,
  3,
);
console.log('RGB LED acknowledged', ledAck.requestId);
```

RGB LED support is hardware-dependent. Unsupported glasses should report an SDK error or capability status.

## Microphone And Audio

Android:

```kotlin
sdk.setPreferredMic(MicPreference.AUTO)
sdk.setOwnAppAudioPlaying(false)
sdk.setMicState(enabled = true)
```

iOS:

```swift
sdk.setPreferredMic(.auto)
sdk.setOwnAppAudioPlaying(false)
sdk.setMicState(enabled: true)
```

React Native:

```ts
await BluetoothSdk.setOwnAppAudioPlaying(false);
await BluetoothSdk.setMicState(true);
```

Microphone audio events and local transcription are advanced capabilities. Gate them behind explicit user permission and in-app controls.

`setMicState(enabled)` defaults to glasses microphone audio, transcript events off, and LC3 events off. Microphone audio events are continuous while capture is enabled; glasses-side Voice Activity Detection status is reported separately through `voice_activity_detection_status` and `speaking_status` events when supported.

Phone-originated playback is routed by the OS, not by the BLE command channel. On Android, Mentra Live initiates Bluetooth Classic bonding after BLE connects; accept the system pairing dialog so media audio can route to the glasses. On iOS, users must pair/connect the glasses from Settings > Bluetooth and select them as the audio output because apps cannot initiate Bluetooth Classic audio pairing.

Mentra Live and G2 both have microphones. Mentra Live has a speaker; G2 does not. Gate speaker playback UI by the connected model.

Mentra Live also supports a BLE-controlled media step volume. This controls the glasses volume, not the phone output route:

```kotlin
val volume = sdk.getGlassesMediaVolume()
sdk.setGlassesMediaVolume(8)
```

```ts
const volume = await BluetoothSdk.getGlassesMediaVolume();
await BluetoothSdk.setGlassesMediaVolume(8);
```

Volume values are in the `0..15` range.

## Camera Photo Upload

Use photo requests when your app needs the glasses to capture a photo and upload it to your backend. Mentra Live has a camera; G2 does not. The phone sends the command over Bluetooth, then the photo is delivered to the `webhookUrl`.

Android:

```kotlin
val photo = sdk.uploadPhoto(
    PhotoRequest(
        requestId = "assistant-${System.currentTimeMillis()}",
        size = PhotoSize.MEDIUM,
        webhookUrl = "https://api.example.com/mentra/photo",
        authToken = "optional-token",
        compress = PhotoCompression.MEDIUM,
        sound = true,
        exposureTimeNs = null,
        iso = null,
    )
)
println("Photo delivered: ${photo.response.requestId}")
```

iOS:

```swift
let photo = try await sdk.uploadPhoto(
    PhotoRequest(
        requestId: "assistant-\(Date().timeIntervalSince1970)",
        size: .medium,
        webhookUrl: "https://api.example.com/mentra/photo",
        authToken: "optional-token",
        compress: .medium,
        sound: true,
        exposureTimeNs: nil,
        iso: nil
    )
)
print("Photo delivered: \(photo.requestId)")
```

React Native:

```ts
const photo = await BluetoothSdk.uploadPhoto({
  requestId: `assistant-${Date.now()}`,
  size: 'medium',
  webhookUrl: 'https://api.example.com/mentra/photo',
  authToken: 'optional-token',
  compress: 'medium',
  sound: true,
  exposureTimeNs: null,
  iso: null,
});
console.log('Photo delivered', photo.photoUrl ?? photo.uploadUrl);
```

`uploadPhoto(...)` resolves after capture and webhook delivery finish. It rejects when the glasses reject the request, phone-side Bluetooth fallback upload fails, the SDK cannot send the command, or the terminal photo response times out. Omit `exposureTimeNs` or pass `null` for auto exposure. Pass a positive nanosecond value for one-shot manual exposure, for example `8_333_333` for about 1/120s. Pass `iso` with manual exposure when you want a specific sensor gain; `iso` is ignored when auto exposure is active. The camera light is always enabled for photo capture and streaming as a privacy indicator.

Your webhook should accept multipart form data with a `photo` file and `requestId`. If you include `authToken`, the uploader adds `Authorization: Bearer <token>` on the webhook request.

For local development, run `python3 local-demo-cloud/server.py` from the Starter Kit root and use the printed LAN `/upload` URL. Do not use `localhost`.

### Photos over Wi-Fi (React Native)

To keep the photo on the phone and upload nothing, use `capturePhoto`: with `preview: true` its preview comes first, and the full photo stays on the glasses until `photo()` asks for it. `photo()` and `takePhoto(options)` bring the full photo over the fast link (the glasses Wi-Fi) while it is up, whoever holds it, and over Bluetooth otherwise. `BluetoothSdk.link.state` says whether the glasses are connected (`glasses`) and the fast link is up (`fast`); an app that takes many photos can open a camera session (below), or hold the fast link itself for as long as it needs it:

```ts
import BluetoothSdk, {type LinkState} from '@mentra/bluetooth-sdk';

await BluetoothSdk.link.openFast(); // resolves once the fast link is up
const stop = BluetoothSdk.link.onChange((state: LinkState) => {
  console.log(`fast link ${state.fast}`); // "down" while it is lost, "up" when it is back
});
const capture = BluetoothSdk.capturePhoto({size: 'medium', sound: true});
const photo = await capture.photo(); // over Wi-Fi while the fast link is up
await BluetoothSdk.link.closeFast();
stop();
```

The SDK picks the radio (Wi-Fi Direct on Android with glasses that support it, the glasses' hotspot otherwise) and shares the one link with its other users; it goes down once nobody holds it. Both calls are idempotent. `openFast()` rejects if the link can't come up; photos keep going over Bluetooth. While it is held, the SDK brings the link back after the glasses restart. On an iPhone, joining the glasses' hotspot takes the phone's Wi-Fi while it is held, so hold it only while you take photos. The React Native example's Camera tab shows it in its Deferred photos card.

`openCamera(options)` opens the camera for a stretch of work (documenting a site, a walk-through). While it is open the camera stays warm, so each photo is taken at once, and the SDK holds the fast link for you: you don't call `link.openFast()` yourself.

- `await session.capture(options)` takes one photo now (a tap), with these options over the session's.
- To take photos back to back, ask for each once the session has room for it: `await session.ready()`, then `session.capture({...options, queue: true})`. A queued capture waits in the glasses camera's own queue behind the photo being taken, so the camera goes as fast as it can with no round trip between photos; a capture without `queue` (a tap) waits until the camera is free, so it is taken now or refused, never late.
  - `ready()` resolves while the glasses are connected and fewer than 12 of the session's photos are unreleased with the fast link up, or none over Bluetooth only. So with the fast link up you get about one photo a second; without it (the glasses out of Wi-Fi range, or the link couldn't come up), about one every 4 to 5 seconds, over Bluetooth, at Bluetooth's size (1280x960 for `size: "auto"`). Once the link is back it speeds up again by itself. `link.state.fast` and `link.onChange` tell you which.
  - `ready()` waits while the glasses are disconnected, and rejects once the session closes.
- Each photo is a capture like `capturePhoto`'s. Release each one once you have it (`photo()`, then `release()`): `ready()` counts the unreleased ones. Release a queued capture you no longer want before the camera takes it, and the glasses drop it.
- `close()` stops taking photos, and resolves once every photo the session handed out is released.

```ts
const camera = BluetoothSdk.openCamera({size: "medium"});
const one = await camera.capture({sound: true}); // a tap
let running = true;
while (running) {
  await camera.ready(); // room for another: one at a time over Bluetooth
  const capture = await camera.capture({sound: false, queue: true}); // silent, queued on the glasses camera
  capture.captured.then(async () => {
    const photo = await capture.photo(); // {fileUri, thumbnail, ...}
    await capture.release(); // over Bluetooth, the next photo waits for this
  });
}
await camera.close();
```

## Camera Video Recording

Use video recording when your app needs a clip instead of a still image. Start recording with optional per-recording settings, then stop recording with an optional webhook URL. `maxRecordingTimeMinutes` is an auto-stop guard; `0` or an omitted value records until your app stops recording or the glasses interrupt it. Pass the webhook URL and auth token at stop time so upload credentials can be fresh when the recording ends.

Android:

```kotlin
val requestId = "video-${System.currentTimeMillis()}"

val started = sdk.startVideoRecording(
    VideoRecordingRequest(
        requestId = requestId,
        save = true,
        sound = true,
        width = 1280,
        height = 720,
        fps = 30,
        maxRecordingTimeMinutes = 1,
    )
)
println("Video started: ${started.status}")

val stopped = sdk.stopVideoRecording(
    requestId = requestId,
    webhookUrl = "https://api.example.com/mentra/video",
    authToken = "optional-token",
)
println("Video uploaded: ${stopped.status}")
```

iOS:

```swift
let requestId = "video-\(Date().timeIntervalSince1970)"

let started = try await sdk.startVideoRecording(
    VideoRecordingRequest(
        requestId: requestId,
        save: true,
        sound: true,
        width: 1280,
        height: 720,
        fps: 30,
        maxRecordingTimeMinutes: 1
    )
)
print("Video started: \(started.status)")

let stopped = try await sdk.stopVideoRecording(
    requestId: requestId,
    webhookUrl: "https://api.example.com/mentra/video",
    authToken: "optional-token"
)
print("Video uploaded: \(stopped.status)")
```

React Native:

```ts
const requestId = `video-${Date.now()}`;

const started = await BluetoothSdk.startVideoRecording(requestId, true, true, {
  width: 1280,
  height: 720,
  fps: 30,
  maxRecordingTimeMinutes: 1,
});
console.log('Video started', started.status);

const stopped = await BluetoothSdk.stopVideoRecording(
  requestId,
  'https://api.example.com/mentra/video',
  'optional-token',
);
console.log('Video uploaded', stopped.status);
```

`startVideoRecording(...)` resolves from `recording_started`. `stopVideoRecording(...)` without a webhook resolves from `recording_stopped`; when you pass a webhook URL, it waits for `recording_stopped` plus video `media_success`, and rejects on video `media_error`. Raw `video_recording_status`, `media_success`, and `media_error` events remain available for listeners that need the glasses event stream directly. The video upload webhook should accept multipart form data with a `video` or `file` field and `requestId`.

## Streaming

Use streaming requests when your app needs Mentra Live to stream camera video to an RTMP, SRT, or WHIP endpoint. G2 does not have a camera. The SDK selects the protocol from the URL prefix.

| URL prefix | Protocol |
| --- | --- |
| `rtmp://` or `rtmps://` | RTMP |
| `srt://` | SRT |
| `http://` or `https://` | WHIP / WebRTC ingest |

Android:

```kotlin
val streamId = "stream-${System.currentTimeMillis()}"

val started = sdk.startStream(
    StreamRequest(
        streamUrl = streamUrl,
        streamId = streamId,
        video = StreamVideoConfig(fps = 15),
    )
)
println("Stream started: ${started.status}")
val stopped = sdk.stopStream()
println("Stream stopped: ${stopped.status}")
```

iOS:

```swift
let streamId = "stream-\(Int(Date().timeIntervalSince1970 * 1000))"

let started = try await sdk.startStream(
    StreamRequest(
        streamUrl: streamUrl,
        streamId: streamId,
        video: StreamVideoConfig(fps: 15)
    )
)
print("Stream started: \(started.status)")
let stopped = try await sdk.stopStream()
print("Stream stopped: \(stopped.status)")
```

React Native:

```ts
const streamId = `stream-${Date.now()}`;

const started = await BluetoothSdk.startStream({
  type: 'start_stream',
  streamUrl,
  streamId,
  video: {fps: 15},
});
console.log('Stream started', started.status);
const stopped = await BluetoothSdk.stopStream();
console.log('Stream stopped', stopped.status);
```

The SDK sends stream keep-alives automatically while streaming and reports keep-alive failures through `stream_status`. For local streaming development, use `local-demo-cloud` and paste the printed RTMP, SRT, or WHIP publish URL into the example app.

## Wi-Fi And Hotspot

Android:

```kotlin
val networks = sdk.requestWifiScan()
val wifiStatus = sdk.sendWifiCredentials(ssid = "Office WiFi", password = "secret")
val forgetStatus = sdk.forgetWifiNetwork("Office WiFi")
val hotspotStatus = sdk.setHotspotState(enabled = true)
```

iOS:

```swift
let networks = try await sdk.requestWifiScan()
let wifiStatus = try await sdk.sendWifiCredentials(ssid: "Office WiFi", password: "secret")
let forgetStatus = try await sdk.forgetWifiNetwork(ssid: "Office WiFi")
let hotspotStatus = try await sdk.setHotspotState(enabled: true)
```

React Native:

```ts
const networks = await BluetoothSdk.requestWifiScan();
const wifiStatus = await BluetoothSdk.sendWifiCredentials('Office WiFi', 'secret');
const forgetStatus = await BluetoothSdk.forgetWifiNetwork('Office WiFi');
```

The React Native SDK has no hotspot calls: it runs the glasses Wi-Fi link itself, and your app never sees its network name, password or address. Hold it with the fast link while you take photos (see [Photos over Wi-Fi](#photos-over-wi-fi-react-native)).

## Version, Maintenance, And Diagnostics

| Area | Android | iOS | React Native |
| --- | --- | --- | --- |
| Version info | `requestVersionInfo()` | `requestVersionInfo()` | `requestVersionInfo()` |
| Stream status | `onStreamStatus` | `BluetoothEvent.streamStatus` | `stream_status` listener |
| SDK diagnostics | `onLog`, `onError` | `didLog`, `didFail` | `log` events and rejected promises |

Expose advanced controls only when SDK status/capability signals say the connected device supports them.

## Android Listener

```kotlin
interface MentraBluetoothSdkListener {
    fun onStateChanged(state: MentraBluetoothState) {}
    fun onGlassesChanged(glasses: GlassesRuntimeState) {}
    fun onSdkStateChanged(sdk: PhoneSdkRuntimeState) {}
    fun onScanChanged(scan: BluetoothScanState) {}
    fun onDeviceDiscovered(device: Device) {}
    fun onScanStopped(reason: ScanStopReason) {}
    fun onButtonPress(event: ButtonPressEvent) {}
    fun onTouch(event: TouchEvent) {}
    fun onSwipe(event: SwipeEvent) {}
    fun onHeadUpChanged(headUp: Boolean) {}
    fun onBatteryStatus(event: BatteryStatusEvent) {}
    fun onWifiStatusChanged(event: WifiStatusEvent) {}
    fun onHotspotStatusChanged(event: HotspotStatusEvent) {}
    fun onHotspotError(event: HotspotErrorEvent) {}
    fun onGalleryStatus(event: GalleryStatusEvent) {}
    fun onPhotoResponse(event: PhotoResponseEvent) {}
    fun onStreamStatus(event: StreamStatusEvent) {}
    fun onKeepAliveAck(event: KeepAliveAckEvent) {}
    fun onMicPcm(event: MicPcmEvent) {}
    fun onMicLc3(event: MicLc3Event) {}
    fun onLocalTranscription(event: LocalTranscriptionEvent) {}
    fun onDefaultDeviceChanged(device: Device?) {}
    fun onLog(message: String) {}
    fun onError(error: BluetoothError) {}
    fun onRawEvent(eventName: String, values: Map<String, Any>) {}
}
```

Callbacks are delivered on the Android main thread by default. Set `MentraBluetoothSdkConfig(deliverCallbacksOnMainThread = false)` only if your app is prepared to receive callbacks on the SDK/event thread.

## iOS Delegate

```swift
@MainActor
public protocol MentraBluetoothSDKDelegate: AnyObject {
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didUpdate state: MentraBluetoothState)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didUpdateGlasses glasses: GlassesRuntimeState)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didUpdateSdkState sdkState: PhoneSdkRuntimeState)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didUpdateScan scan: BluetoothScanState)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didDiscover device: Device)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didStopScan reason: ScanStopReason)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didReceive event: BluetoothEvent)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didReceiveMicPcm event: MicPcmEvent)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didReceiveMicLc3 event: MicLc3Event)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didChangeDefaultDevice device: Device?)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didLog message: String)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didFail error: BluetoothError)
}
```

Delegate methods have default empty implementations, so Swift apps can implement only the callbacks they need.

## React Native Events

React Native components should use `useBluetoothEvent()` for SDK events. The hook keeps the callback typed and removes the native subscription when the component unmounts:

```tsx
import {useBluetoothEvent} from '@mentra/bluetooth-sdk/react';

export function HardwareEventLogger() {
  useBluetoothEvent('button_press', (event) => console.log(event));
  useBluetoothEvent('touch_event', (event) => console.log(event));
  useBluetoothEvent('stream_status', (event) => console.log(event));
  useBluetoothEvent('mic_pcm', (event) => {
    console.log(event.sampleRate, event.bitsPerSample, event.channels, event.encoding);
    console.log(event.pcm);
  });

  return null;
}
```

For non-React modules, `BluetoothSdk.addListener(...)` is the low-level subscription API. Keep the returned subscription and call `remove()` when the listener is no longer needed.

The React Native event surface is typed through `BluetoothSdkEventMap`. These are the public event names accepted by `useBluetoothEvent()` and `BluetoothSdk.addListener()`:

| Event name | Payload type | When it fires |
| --- | --- | --- |
| `log` | `LogEvent` | SDK diagnostic log line. |
| `device_discovered` | `Device` | A supported glasses device is discovered during scan. |
| `default_device_changed` | `{device?: Device}` | The SDK default device changes. |
| `glasses_not_ready` | `GlassesNotReadyEvent` | A command needs ready glasses but the connected device is not ready. |
| `button_press` | `ButtonPressEvent` | Glasses button press. |
| `touch_event` | `TouchEvent` | Glasses touch or swipe gesture. |
| `head_up` | `HeadUpEvent` | Head-up state changes. |
| `voice_activity_detection_status` | `VoiceActivityDetectionStatusEvent` | Voice Activity Detection on/off state changes. |
| `speaking_status` | `SpeakingStatusEvent` | Glasses-side speech activity changes. |
| `battery_status` | `BatteryStatusEvent` | Battery update from glasses. |
| `local_transcription` | `LocalTranscriptionEvent` | SDK local transcription text update. |
| `wifi_status_change` | `WifiStatusChangeEvent` | Glasses Wi-Fi connection state changes. |
| `photo_response` | `PhotoResponseEvent` | Terminal photo request success or failure event. `uploadPhoto(...)` resolves after capture and webhook delivery finish, and rejects on glasses, phone-relay, send, or timeout failure. |
| `video_recording_status` | `VideoRecordingStatusEvent` | Video recording start/stop succeeds or fails, or a status query reports whether the glasses are recording. `startVideoRecording(...)` resolves from `recording_started`; `stopVideoRecording(...)` resolves from `recording_stopped` unless a webhook upload was requested, in which case it waits for upload success. |
| `media_success` / `media_error` | `MediaUploadEvent` | Raw glasses media upload completion events. Video webhook stops use these events to resolve or reject the `stopVideoRecording(...)` promise after recording has stopped. |
| `gallery_status` | `GalleryStatusEvent` | Gallery content/camera-busy status changes. |
| `settings_ack` | `SettingsAckEvent` | Raw gallery/button/FOV setting acknowledgements from the glasses. Gallery and button settings return this shape; `setCameraFov(...)` returns `CameraFovResult` after the raw ack reports that the hardware setting was applied. |
| `compatible_glasses_search_stop` | `CompatibleGlassesSearchStopEvent` | Compatible-glasses search stops for a model. |
| `swipe_volume_status` | `SwipeVolumeStatusEvent` | Swipe-volume setting changes. |
| `switch_status` | `SwitchStatusEvent` | Glasses switch status changes. |
| `rgb_led_control_response` | `RgbLedControlResponseEvent` | Raw RGB LED command success or failure event. `rgbLedControl(...)` resolves with a successful response and rejects on ASG failure. |
| `pair_failure` | `PairFailureEvent` | Bluetooth pairing fails. |
| `audio_pairing_needed` | `AudioPairingNeededEvent` | The phone needs Bluetooth audio pairing for the device. |
| `audio_connected` | `AudioConnectedEvent` | Bluetooth audio connects. |
| `audio_disconnected` | `AudioDisconnectedEvent` | Bluetooth audio disconnects. |
| `mic_pcm` | `MicPcmEvent` | PCM microphone frame arrives. |
| `mic_lc3` | `MicLc3Event` | LC3 microphone frame arrives. |
| `stream_status` | `StreamStatusEvent` | Camera stream lifecycle, reconnect, or error state changes. |
| `keep_alive_ack` | `KeepAliveAckEvent` | Glasses acknowledge a stream keep-alive request. |

For request/response commands, prefer the value returned by the method. Use listeners for ongoing hardware streams and status updates. React Native event payload fields use camelCase: `touch_event` includes `deviceModel` and `gestureName`, successful `photo_response` events include `uploadUrl` and may include webhook-returned `photoUrl`, `statusUrl`, `contentType`, or `fileSizeBytes`, successful `media_success` events include `requestId`, `mediaUrl`, and `mediaType`, hotspot errors include `errorMessage`, and `gallery_status` includes `hasContent` and `cameraBusy`. `mic_pcm` includes `sampleRate`, `bitsPerSample`, `channels`, and `encoding`; `mic_lc3` includes `sampleRate`, `channels`, `encoding`, `frameDurationMs`, `frameSizeBytes`, `bitrate`, and `packetizedFromGlasses`.

Android and iOS expose typed callbacks/delegate methods instead of the React Native string event API. Android uses `MentraBluetoothSdkListener` methods such as `onStateChanged`, `onGlassesChanged`, `onSdkStateChanged`, `onScanChanged`, `onDeviceDiscovered`, `onButtonPress`, `onVoiceActivityDetectionStatus`, `onSpeakingStatus`, `onPhotoResponse`, `onVideoRecordingStatus`, `onMediaUpload`, `onMicPcm`, and `onStreamStatus`. iOS uses `MentraBluetoothSDKDelegate` methods such as `mentraBluetoothSDK(_:didUpdate:)`, `mentraBluetoothSDK(_:didUpdateGlasses:)`, `mentraBluetoothSDK(_:didUpdateSdkState:)`, `mentraBluetoothSDK(_:didUpdateScan:)`, `mentraBluetoothSDK(_:didDiscover:)`, `mentraBluetoothSDK(_:didReceive:)`, `mentraBluetoothSDK(_:didReceiveMicPcm:)`, and `mentraBluetoothSDK(_:didReceiveMicLc3:)`; `didReceive` carries `BluetoothEvent.videoRecordingStatus` and `BluetoothEvent.mediaUpload` for video lifecycle and upload events. Microphone audio callbacks use `MicPcmEvent` and `MicLc3Event` objects with the same metadata as React Native.

## SDK Models

| Model | Android | iOS | React Native | Purpose |
| --- | --- | --- | --- | --- |
| Device model | `DeviceModel` | `DeviceModel` | `DeviceModel` / `DeviceModels` | Supported family such as Mentra Live, Mentra Nex, G1, G2, Mach1, Z100, Frame, simulated, or R1. |
| Discovered device | `Device` | `Device` | `Device` | Scan result containing typed model, name, platform address/identifier, optional RSSI, and stable id. RSSI may be undefined at first discovery. Do not parse `id`; use the typed fields. |
| Connection state | `GlassesConnectionState` | `GlassesConnectionState` | `GlassesConnectionStatus` | Link-layer state: disconnected, scanning, connecting, bonding, or connected. React Native uses a discriminated union where `fullyBooted` only exists on the connected state. |
| Full runtime state | `MentraBluetoothState` | `MentraBluetoothState` | `useMentraBluetooth()` | Grouped app-facing state with `glasses`, `sdk`, and `scan`. |
| Glasses runtime state | `GlassesRuntimeState` | `GlassesRuntimeState` | `useMentraBluetooth().glasses` | Connected device snapshot: connection/readiness, model, firmware, battery, Wi-Fi, hotspot (Android and iOS only), and signal metadata when connected. |
| Phone SDK runtime state | `PhoneSdkRuntimeState` | `PhoneSdkRuntimeState` | `useMentraBluetooth().sdk` | Default device, gallery mode, microphone route, Wi-Fi scan results, scan activity, system mic availability, other Bluetooth audio status, and logs. |
| Scan state | `BluetoothScanState` | `BluetoothScanState` | `useMentraBluetooth().scan` | Stable-order discovered devices and active scan state. |
| SDK error | `BluetoothException` / `BluetoothError` | `BluetoothError` | rejected promise or `log`/typed event | Permission, connection, unsupported-capability, command, or native failure. |

## Defaults

| API | Default behavior |
| --- | --- |
| Android `MentraBluetoothSdk.create` | Uses `MentraBluetoothSdkConfig()` with callbacks delivered on the Android main thread. |
| iOS `MentraBluetoothSDK()` | Uses `.default` configuration. |
| `connect` / `connectDefault` | `connect` saves connected glasses as default and cancels existing connection attempts unless options override that behavior. `connectDefault` uses the app-restored default device. |
| `displayText` | Defaults to `x = 0`, `y = 0`, `size = 24` when supported by the platform call. |
| `setMicState` | `useGlassesMic = true`, `sendTranscript = false`, and `sendLc3Data = false` unless explicitly set. |
| `PhotoRequest` / `uploadPhoto` | Pass explicit size, compression, and sound. `exposureTimeNs` is optional; omitted or `null` means auto exposure. `iso` is only used with manual `exposureTimeNs`. The camera light is always enabled by the SDK. |
| `startVideoRecording` / `stopVideoRecording` | `startVideoRecording` resolves from `recording_started`. `stopVideoRecording` without a webhook resolves from `recording_stopped`; with a webhook it waits for `recording_stopped` plus video `media_success` and rejects on video `media_error`. |
| `StreamRequest` / `startStream` | `sound = true` by default in native SDK calls. The SDK sends stream keep-alives automatically, and the camera light is always enabled while streaming. |

## Error Handling

Use SDK errors for user-recoverable behavior:

- Permission missing.
- Bluetooth off or unavailable.
- Device not discovered.
- Device disconnected.
- Capability unsupported on the connected model.
- Command rejected by glasses.
- Native subsystem failed.

Do not infer connected state from exceptions alone. Always reconcile with the latest status callback or snapshot.
