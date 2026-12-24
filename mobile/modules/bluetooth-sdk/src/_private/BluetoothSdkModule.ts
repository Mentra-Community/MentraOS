import {createScanSession} from "./scanSession"
import {NativeModule, requireNativeModule} from "expo"
import {Platform} from "react-native"

import {installNativeLogConsole, installSdkUpdateNotice} from "./nativeLogConsole"

import {
  type BluetoothSettingsUpdate,
  type BluetoothSdkModuleEvents,
  type BluetoothStatus,
  type PhotoCaptureDefaults,
  type CalendarEvent,
  CAMERA_FOV_DEFAULT,
  CAMERA_FOV_MAX,
  CAMERA_FOV_MIN,
  type CameraFovPreset,
  type CameraFovRequest,
  type CameraFovOverrideRequest,
  type CameraFovResult,
  type CameraFovSetting,
  type CameraRoiPosition,
  type CameraStatusEvent,
  type ConnectOptions,
  type DashboardMenuItem,
  type Device,
  DeviceModels,
  type DeviceModel,
  type GlassesMediaVolumeGetResult,
  type GlassesMediaVolumeSetResult,
  type GlassesStatus,
  type GalleryStatusEvent,
  type HotspotStatusChangeEvent,
  type MicPickupMode,
  type MicPreference,
  type NativePhoneNotification,
  type NativeNotificationConfig,
  type NativeNotificationStatus,
  type MicTuning,
  type ObservableStoreCategory,
  type OtaQueryResult,
  type OtaStartAckEvent,
  type BluetoothSdkSubscription,
  type CapturePhotoParams,
  type PhotoCapture,
  type PhotoCaptureParams,
  type PhotoCaptureWithPreview,
  type PhotoPreview,
  type PhotoTaken,
  type PhotoThumbnail,
  type PhotoUploadParams,
  type PhotoSuccessResponseEvent,
  type PublicBluetoothStatus,
  type RgbLedAction,
  type RgbLedColor,
  type RgbLedControlSuccessResponseEvent,
  type ScanDiagnostic,
  type ScanModelOptions,
  type ScanOptions,
  type SettingsAckSuccessEvent,
  type StreamStartRequest,
  type StreamStatusEvent,
  type TouchGesture,
  type VideoRecordingStartedStatusEvent,
  type VideoRecordingSettings,
  type VideoRecordingStoppedStatusEvent,
  type VideoRecordingStatusEvent,
  type VersionInfoResult,
  type VoiceActivityDetectionStrictness,
  type WarmUpCameraParams,
  type SavedWifiNetworksResult,
  type WifiForgetResult,
  type WifiSearchResult,
  type WifiStatusChangeEvent,
  type WearSettings,
  type WearStatus,
  wearSettingsFromNative,
} from "../BluetoothSdk.types"
import {warmUpCameraParamsForNative} from "./cameraRequestPayload"
import {photoCaptureParamsForNative, photoUploadParamsForNative} from "./photoRequestPayload"
import {streamRequestParamsForNative} from "./streamRequestPayload"

/**
 * Private React Native native-module facade.
 *
 * This file intentionally lives under `_private` so the package root can expose
 * a small SDK surface while MentraOS uses its monorepo-only internal alias
 * during migration. Raw status getters/listeners stay here so React hooks can
 * shape native store snapshots before app code sees them.
 */

type GlassesListener = (changed: Partial<GlassesStatus>) => void
type BluetoothStatusListener = (changed: Partial<PublicBluetoothStatus>) => void
type MaybePromise<T> = T | Promise<T>

declare class BluetoothSdkNativeModule extends NativeModule<BluetoothSdkModuleEvents> {
  // Observable Store Functions (native)
  getGlassesStatus(): Promise<GlassesStatus>
  getBluetoothStatus(): Promise<PublicBluetoothStatus>
  getDefaultDevice(): Promise<Device | null>
  update(category: ObservableStoreCategory, values: object): Promise<void>

  // Display Commands
  displayEvent(params: Record<string, unknown>): Promise<void>
  displayText(text: string, x?: number, y?: number, size?: number): Promise<void>
  clearDisplay(): Promise<void>
  setDashboardContent(content: string): Promise<void>

  // Connection Commands
  requestStatus(): Promise<void>
  connectDefault(options?: ConnectOptions): Promise<void>
  connectDefaultWithOptions(options: Required<ConnectOptions>): Promise<void>
  setDefaultDevice(device: Device | null): Promise<void>
  /** Android only: iOS cannot read its Bluetooth bonds. */
  getBondedGlasses?: () => Promise<{name: string; address: string} | null>
  getScanDiagnostic?: (model: DeviceModel) => Promise<ScanDiagnostic | null>
  startScan(model: DeviceModel): Promise<void>
  stopScan(): Promise<void>
  scan(options: ScanOptions): Promise<Device[]>
  scan(model: DeviceModel, options?: ScanModelOptions): Promise<Device[]>
  connect(device: Device, options?: ConnectOptions): Promise<void>
  connectWithOptions(device: Device, options: Required<ConnectOptions>): Promise<void>
  cancelConnectionAttempt(): Promise<void>
  connectDefaultController(): Promise<void>
  disconnectController(): Promise<void>
  connectSimulated(): Promise<void>
  disconnect(): Promise<void>
  forget(): Promise<void>
  /** Explicit Unpair also resets connected NIMO glasses before forgetting. */
  /** removeBond (Android): remove the phone's bond even when the glasses would take this phone back with it. */
  unpair(removeBond?: boolean | null): Promise<void>
  forgetController(): Promise<void>
  showDashboard(): Promise<void>
  setBrightness(level: number, autoMode?: boolean | null): Promise<void>
  setAutoBrightness(enabled: boolean): Promise<void>
  setDashboardPosition(height: number, depth: number): Promise<void>
  setDashboardMenu(items: DashboardMenuItem[]): Promise<void>
  setCalendarEvents(events: CalendarEvent[]): Promise<void>
  setHeadUpAngle(angleDegrees: number): Promise<void>
  setImuEnabled(enabled: boolean): Promise<void>
  setScreenDisabled(disabled: boolean): Promise<void>
  ping(): Promise<void>
  dbg1(): Promise<void>
  dbg2(): Promise<void>

  // Incident Reporting
  sendIncidentId(incidentId: string, apiBaseUrl?: string | null): Promise<void>
  /**
   * Tell Mentra Live that Cloud recorded `reportId` for the BES crash incident
   * `incidentKey`. Resolves only on the glasses' matching `ok:true` ack; rejects
   * on `ok:false`, disconnect, or after 10 s. Call `sendIncidentId` only after it resolves.
   */
  sendBesCrashReported(incidentKey: string, reportId: string): Promise<void>

  // WiFi Commands
  requestWifiScan(): Promise<WifiSearchResult[]>
  getSavedWifiNetworks(): Promise<SavedWifiNetworksResult>
  sendWifiCredentials(ssid: string, password: string): Promise<WifiStatusChangeEvent>
  forgetWifiNetwork(ssid: string): Promise<WifiForgetResult>
  setHotspotState(enabled: boolean): Promise<HotspotStatusChangeEvent>
  /** The glasses messages: an event, resolved with the link once its node acknowledged it. */
  transportSend(to: string, type: string, body: string, options: string): Promise<{link: string}>
  /**
   * A request, resolved with its ok's body (JSON); rejected with the error's code. Progress comes
   * as `transport_event` with `progressOf: progressTag`.
   */
  transportRequest(
    to: string,
    type: string,
    body: string,
    options: string,
    timeoutMs: number,
    progressTag: string,
  ): Promise<string>
  /**
   * The native glasses transport: resolves with the link once the glasses have the file, or its
   * `length` bytes from `offset`. Progress comes as `transport_file_progress`.
   */
  transportSendFile(
    endpoint: string,
    path: string,
    name: string,
    size: number,
    sha256: string,
    needsFastLink: boolean,
    offset: number,
    length: number,
  ): Promise<{link: string}>
  /** The links up now to an endpoint, as JSON: `{"messages": [...], "files": [...]}`. */
  transportRoutes(endpoint: string): string
  /** Enable or disable Wi-Fi ADB on Mentra Live (no-op on other devices). */
  setWifiAdbState(enabled: boolean, expectedBluetoothMac?: string): Promise<void>
  /** Set the glasses system clock when phone detects clock skew (Mentra Live and G2). */
  setSystemTime(timestampMs: number): Promise<void>
  /** Logs current WiFi frequency (MHz) and 5 GHz band to Android logcat. */
  logCurrentWifiFrequency(): Promise<void>

  // Gallery Commands
  setGalleryServerEnabled(enabled: boolean): Promise<SettingsAckSuccessEvent>
  setTouchGestureDefaultBehaviorEnabled(gesture: TouchGesture, enabled: boolean): Promise<SettingsAckSuccessEvent>
  setGalleryModeEnabled(enabled: boolean): Promise<SettingsAckSuccessEvent>
  setVoiceActivityDetectionEnabled(enabled: boolean): Promise<void>
  /** Mentra Live 2 set_mic_tuning open and close levels. */
  setVoiceActivityDetectionStrictness(strictness: VoiceActivityDetectionStrictness): Promise<void>
  /** Mentra Live 2 set_mic_pickup_mode. */
  setMicPickupMode(mode: MicPickupMode): Promise<MicPickupMode>
  /** Mentra Live center-mic loudness / Barrier gate (cs_swit type 10). */
  setLoudnessGateEnabled(enabled: boolean): Promise<void>
  /** Mentra Live wear detection (cs_swit type 11). */
  setWearDetectionEnabled(enabled: boolean): Promise<void>
  /** Mentra Live power-off after the unworn power-off timeout (cs_swit type 12). */
  setUnwornPowerOffEnabled(enabled: boolean): Promise<void>
  /** Mentra Live unworn power-off timeout, kept by the glasses (cs_upto / unworn_power_off_timeout). */
  setUnwornPowerOffTimeout(ms: number): Promise<number>
  getWearStatus(): Promise<WearStatus>
  getWearSettings(): Promise<WearSettings>
  /**
   * Mentra Live mic tuning. `null` clears every override and returns the
   * glasses to firmware defaults.
   *
   * Deliberately absent from the public SDK surface: it is a super-mode
   * calibration aid whose values only make sense next to a live RMS readout.
   */
  setMicTuning(tuning: MicTuning | null): Promise<void>
  /**
   * Ask the glasses to report the tuning they are actually running. The answer
   * arrives as a `mic_tuning_state` event, which is also emitted unprompted
   * after every set, so a screen that subscribes on mount and calls this on
   * focus never has to guess.
   */
  requestMicTuningState(): Promise<void>
  /** Enable or disable the `mic_rms` readout. Auto-disabled on disconnect. */
  setMicRmsTelemetry(enabled: boolean): Promise<void>
  /**
   * Mentra Live wear detection. Internal / Super Mode only.
   *
   * Reporting is RAM-only on the glasses and must not go through `cs_swit`
   * type 1 (that bit is NV-backed). `resetWearTuning` both restores the
   * firmware vote defaults and turns reporting off.
   */
  queryWearState(): Promise<void>
  setWearReporting(enabled: boolean): Promise<void>
  /** Negative values leave that field unchanged. */
  setWearTuning(intervalMs: number, count: number, majority: number): Promise<void>
  requestWearTuning(): Promise<void>
  resetWearTuning(): Promise<void>
  /**
   * @deprecated Sticky action-button photo presets are deprecated. Prefer per-request
   * `uploadPhoto(...)` options (e.g. `mode: "text"` for text sensor size/crop).
   */
  setPhotoCaptureDefaults(settings: PhotoCaptureDefaults): Promise<SettingsAckSuccessEvent>
  setVideoRecordingDefaults(width: number, height: number, fps: number): Promise<SettingsAckSuccessEvent>
  setMaxVideoRecordingDuration(minutes: number): Promise<SettingsAckSuccessEvent>
  setCameraFov(request: CameraFovRequest): Promise<CameraFovResult>
  setCameraFovOverride(request: CameraFovOverrideRequest): Promise<CameraFovResult>
  releaseCameraFovOverride(leaseId: string): Promise<SettingsAckSuccessEvent>
  /**
   * Configure camera HAL tuning (ANR / gain) on Mentra Live glasses.
   * Sends a {@code camera_tuning_config} BLE message; the ASG client relays it as a
   * {@code camconfig} broadcast so the HAL picks up new parameters without a reboot.
   *
   * Scan-mode convention: pass `{anr: false, gain: false}` when activating scan mode
   * (disables ANR and pixsmart gain) and `{anr: true, gain: true}` to restore defaults.
   */
  setCameraTuningConfig(anrOn: boolean, gainOn: boolean): Promise<SettingsAckSuccessEvent>
  queryGalleryStatus(): Promise<GalleryStatusEvent>
  uploadPhoto(params: PhotoUploadParams): Promise<PhotoSuccessResponseEvent>
  capturePhoto(params: CapturePhotoParams & {preview: true}): PhotoCaptureWithPreview
  capturePhoto(params: CapturePhotoParams): PhotoCapture
  onButtonPhoto(
    params: CapturePhotoParams & {preview: true},
    handler: (capture: PhotoCaptureWithPreview) => void,
  ): BluetoothSdkSubscription
  onButtonPhoto(params: CapturePhotoParams, handler: (capture: PhotoCapture) => void): BluetoothSdkSubscription
  /** {@link onButtonPhoto}'s subscription alone: the caller hears the presses and takes each one's {@link buttonCapture}. */
  subscribeButtonPhotos(params: CapturePhotoParams | null): Promise<void>
  /** The photo the glasses took for a press (`button_press`'s `photo`). */
  buttonCapture(requestId: string, preview: boolean): PhotoCapture
  takePhoto(params: PhotoCaptureParams): Promise<PhotoTaken>
  makePhotoThumbnail(fileUri: string): Promise<PhotoThumbnail | null>
  warmUpCamera(params: WarmUpCameraParams): Promise<CameraStatusEvent>
  stopCameraWarmUp(requestId: string): Promise<void>
  /** Hold or renew `requestId`'s camera-light lease for `durationMs` (`camera_light_hold`). Returns once delivered. */
  holdCameraLightLease(requestId: string, durationMs: number): Promise<void>
  /** End `requestId`'s camera-light lease (`camera_light_release`). Returns once delivered. */
  releaseCameraLight(requestId: string): Promise<void>

  // OTA Commands
  setOtaVersionUrl(otaVersionUrl: string): void
  getOtaVersionUrl(): string
  checkForOtaUpdate(): Promise<boolean>
  startOtaUpdate(otaVersionUrl?: string | null): Promise<OtaStartAckEvent>
  sendOtaQueryStatus(): Promise<OtaQueryResult>
  startAr99OtaFromFile(path: string): Promise<boolean>
  cancelAr99Ota(): Promise<void>
  sendAr99FactoryReset(): Promise<void>
  buildAr99OtaSignature(
    secret: string,
    appName: string,
    currentVersion: string,
    serialNumber: string,
    nonce: string,
  ): string

  // Version Info Commands
  requestVersionInfo(): Promise<VersionInfoResult>

  // Video Recording Commands
  startVideoRecording(
    requestId: string,
    save: boolean,
    sound: boolean,
    settings?: VideoRecordingSettings,
  ): Promise<VideoRecordingStartedStatusEvent>
  stopVideoRecording(
    requestId: string,
    webhookUrl?: string,
    authToken?: string,
    sendToPhone?: boolean,
  ): Promise<VideoRecordingStoppedStatusEvent>
  queryVideoRecordingStatus(requestId: string): Promise<VideoRecordingStatusEvent>

  // Stream Commands
  startStream(params: StreamStartRequest): Promise<StreamStatusEvent>
  stopStream(): Promise<StreamStatusEvent>

  // Microphone Commands
  setMicState(enabled: boolean, useGlassesMic?: boolean, sendTranscript?: boolean, sendLc3Data?: boolean): Promise<void>
  setPreferredMic(preferredMic: MicPreference): Promise<void>
  /**
   * Lock microphone selection to one source (`"glasses"`) until released with `null`.
   *
   * Stronger than [setPreferredMic]: a preference is a ranking the SDK falls through when a source
   * is unavailable, while a pin has no fallback and reports `mic_health` with
   * `reason: "pinned-source-unavailable"` instead. Any source other than `"glasses"` rejects.
   */
  setMicSourcePin(source: string | null): Promise<void>
  /** See the public `setWakeWordDetection`. Native always takes all three arguments. */
  setWakeWordDetection(enabled: boolean, modelDir: string | null, engine: string | null): Promise<void>
  /** Load the intent model (multilingual-e5-small ONNX) at `path`; a no-op when it is loaded. */
  loadTextEmbedder(path: string): Promise<void>
  /** Release the intent model. */
  unloadTextEmbedder(): Promise<void>
  /** The loaded intent model's last hidden state for one sentence's token ids: `ids.length` rows, flattened. */
  textHiddenState(ids: number[]): Promise<number[]>
  /** Whether the active recognizer has `path` loaded. Never blocks on a model load. */
  isSttModelLoaded(path: string): Promise<boolean>
  /** See the public `finishTranscription`. */
  finishTranscription(): Promise<string | null>
  /** See the public `restartTranscriber`. */
  restartTranscriber(): Promise<void>
  /** See the public `setSpeechActivityDetection`. */
  setSpeechActivityDetection(enabled: boolean, options?: {minSilenceMs?: number}): Promise<void>

  // Audio Playback Monitoring
  // Notify native side when our app starts/stops playing audio
  // Used to suspend LC3 mic during audio playback to avoid MCU overload
  setOwnAppAudioPlaying(playing: boolean): Promise<void>

  // Before the app plays: iOS sets the shared audio session's category from its one owner
  // (AudioSessionOwner.swift), which keeps `.playAndRecord` while a mic records (the phone mic, or
  // a Teams call's). Resolves true while one records: nothing else may set the category then, so
  // a player library's own write (expo-audio's setAudioModeAsync) waits. Always false on Android.
  configureAudioSessionForPlayback(): Promise<boolean>

  // Live PCM output stream (miniapp speaker.createStream). MentraOS-internal
  // ? 16-bit LE PCM chunks into a streaming AudioTrack (USAGE_MEDIA, so it
  // follows the phone's media route, e.g. A2DP to glasses). Implemented with
  // AudioTrack on Android and AVAudioEngine on iOS.
  /**
   * Open a PCM stream session. One AudioTrack per id; caller manages ids.
   *
   * `jitterMs` (default 500) is how much audio is queued before playback starts, and the playout
   * cushion after that. Omit it for one-way media, where the default cushion is inaudible; pass a
   * small value for conversational audio, where the same cushion is delay before the far end is
   * heard. Both platforms honor it: playback starts once `jitterMs` is queued or the stream is
   * closed, so a sound shorter than `jitterMs` still plays.
   *
   * A stream that has not received audio yet is aborted when the audio route changes (Bluetooth
   * or glasses connect/disconnect, a call starting or ending, an audio-session interruption), so
   * its next write rejects with "stream not open" instead of playing on a stale route.
   */
  pcmStreamOpen(
    streamId: string,
    sampleRate: number,
    channels: number,
    volume: number,
    jitterMs?: number,
  ): Promise<void>
  /**
   * Append base64 PCM. Resolves with the queued-but-unplayed backlog in ms;
   * blocks (on a background dispatcher) while the backlog is above the
   * backpressure ceiling, so awaited writes self-throttle to realtime.
   */
  pcmStreamWrite(streamId: string, base64: string): Promise<{bufferedMs: number}>
  /** Drain the backlog, then stop. Resolves with the total played duration. */
  pcmStreamClose(streamId: string): Promise<{durationMs: number}>
  /** Stop immediately, dropping any backlog. Idempotent. */
  pcmStreamAbort(streamId: string): Promise<void>
  /**
   * Fetch `url` (HTTP GET) and play its body as raw 16-bit little-endian mono PCM at `sampleRate`
   * while it downloads, through the same stream player as `pcmStreamOpen`. Native code reads the
   * body; audio never crosses into JavaScript. Resolves with the played duration after the whole
   * body has played. Rejects on a non-2xx response or a network error (whatever already played
   * stays played), and with "aborted" after `pcmStreamAbort(streamId)`. Must not block the shared
   * module queue while it runs.
   */
  pcmStreamPlayUrl(
    streamId: string,
    url: string,
    sampleRate: number,
    volume: number,
    jitterMs?: number,
  ): Promise<{durationMs: number}>

  /** Mentra Live only: K900 `cs_getvol` / `sr_getvol`. */
  getGlassesMediaVolume(): Promise<GlassesMediaVolumeGetResult>
  /** Mentra Live only: K900 `cs_vol` / `sr_vol`; level clamped 0??5 on native. */
  setGlassesMediaVolume(level: number): Promise<GlassesMediaVolumeSetResult>

  // RGB LED Control
  rgbLedControl(
    requestId: string,
    packageName: string | null,
    action: RgbLedAction,
    color: RgbLedColor | null,
    onDurationMs: number,
    offDurationMs: number,
    count: number,
  ): Promise<RgbLedControlSuccessResponseEvent>

  // STT Commands
  setSttModelDetails(path: string, languageCode: string): Promise<void>
  getSttModelPath(): Promise<string>
  checkSttModelAvailable(): Promise<boolean>
  validateSttModel(path: string): Promise<boolean>
  extractTarBz2(sourcePath: string, destinationPath: string): Promise<boolean>

  // TTS Commands
  setTtsModelDetails(path: string, languageCode: string): Promise<void>
  getTtsModelPath(): Promise<string>
  getTtsModelLanguage(): Promise<string>
  checkTtsModelAvailable(): Promise<boolean>
  validateTtsModel(path: string): Promise<boolean>
  generateTtsAudio(
    text: string,
    modelPath: string,
    outputPath: string,
    speakerId: number,
    speed: number,
  ): Promise<boolean>

  /** Android G2 content upload. iOS receives ANCS directly and rejects uploads. */
  sendPhoneNotification(notification: NativePhoneNotification): Promise<void>
  configureNativeNotifications(config: NativeNotificationConfig): Promise<void>
  getNativeNotificationStatus(): Promise<NativeNotificationStatus>

  // Helper methods for type-safe observable store access
  updateGlasses(values: Partial<GlassesStatus>): Promise<void>
  updateBluetoothSettings(values: BluetoothSettingsUpdate): Promise<void>
  onGlassesStatus(callback: GlassesListener): () => void
  onBluetoothStatus(callback: BluetoothStatusListener): () => void

  // Process resident-set-size in MB. iOS-only; Android stub returns 0.
  getMemoryMB(): number
}

export type BluetoothSdkInternalModule = BluetoothSdkNativeModule

// This call loads the native module object from the JSI.
// NativeModule<BluetoothSdkModuleEvents> already extends EventEmitter<BluetoothSdkModuleEvents>
const NativeBluetoothSdkModule = requireNativeModule<BluetoothSdkNativeModule>("BluetoothSdk")
installNativeLogConsole(NativeBluetoothSdkModule, Platform.OS)
installSdkUpdateNotice(NativeBluetoothSdkModule)

const DEFAULT_CONNECT_OPTIONS: Required<ConnectOptions> = {
  saveAsDefault: true,
  cancelExistingConnectionAttempt: true,
  requiresAncs: true,
  enableTransportBridging: true,
}

const DEFAULT_SCAN_TIMEOUT_MS = 15_000

function bindNativeMethod<T extends (...args: never[]) => unknown>(module: Record<string, unknown>, name: string): T {
  const method = module[name]
  if (typeof method !== "function") {
    console.warn(`[BluetoothSdk] Native method "${name}" is unavailable ??rebuild the app (bun android / bun ios)`)
    return (async () => {
      throw new Error(`BluetoothSdk.${name} is not available in this native build. Rebuild the app.`)
    }) as T
  }
  return method.bind(module) as T
}

const CAMERA_ROI_MIN = 0
const CAMERA_ROI_MAX = 2
const CAMERA_ROI_POSITION_VALUES: Record<CameraRoiPosition, CameraFovSetting["roiPosition"]> = {
  center: 0,
  bottom: 1,
  top: 2,
}

// Named presets are a convenience layer over the numeric {fov, roiPosition} API.
// The default is the full sensor; "standard" preserves the historical 102° crop.
const CAMERA_FOV_PRESETS: Record<CameraFovPreset, CameraFovSetting> = {
  narrow: {fov: 82, roiPosition: 0},
  standard: {fov: 102, roiPosition: 0},
  wide: {fov: CAMERA_FOV_MAX, roiPosition: 0},
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)))
}

function normalizeCameraFov(request: CameraFovRequest): CameraFovSetting {
  if ("preset" in request) {
    return CAMERA_FOV_PRESETS[request.preset] ?? CAMERA_FOV_PRESETS.standard
  }

  const roiPosition = request.roiPosition ?? "center"

  return {
    fov: clampInteger(Number.isFinite(request.fov) ? request.fov : CAMERA_FOV_DEFAULT, CAMERA_FOV_MIN, CAMERA_FOV_MAX),
    roiPosition: clampInteger(CAMERA_ROI_POSITION_VALUES[roiPosition] ?? 0, CAMERA_ROI_MIN, CAMERA_ROI_MAX) as
      | 0
      | 1
      | 2,
  }
}

function searchResultsForModel(status: Partial<PublicBluetoothStatus>, model: DeviceModel): Device[] {
  return (
    status.searchResults?.filter(
      (device) =>
        device.model === model ||
        (device.model === DeviceModels.UnsupportedMentra &&
          (model === DeviceModels.MentraLive || model === DeviceModels.MentraLive2)),
    ) ?? []
  )
}

function normalizeScanArgs(modelOrOptions: DeviceModel | ScanOptions, options?: ScanModelOptions): ScanOptions {
  if (typeof modelOrOptions === "string") {
    return {model: modelOrOptions, ...options}
  }
  return modelOrOptions
}

function normalizeTimeoutMs(timeoutMs: number | undefined, defaultTimeoutMs: number): number {
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : defaultTimeoutMs
}

function dashboardMenuItemToNative(item: DashboardMenuItem): Record<string, unknown> {
  return {
    ...(item.values ?? {}),
    title: item.title,
    packageName: item.packageName,
  }
}

function adaptConnectionStatusToNative(connection: GlassesStatus["connection"]): Record<string, unknown> {
  switch (connection.state) {
    case "connected":
      return {connectionState: "CONNECTED", connected: true, fullyBooted: connection.fullyBooted}
    case "scanning":
      return {connectionState: "SCANNING", connected: false, fullyBooted: false}
    case "connecting":
      return {connectionState: "CONNECTING", connected: false, fullyBooted: false}
    case "bonding":
      return {connectionState: "BONDING", connected: false, fullyBooted: false}
    case "disconnected":
      return {connectionState: "DISCONNECTED", connected: false, fullyBooted: false}
  }
}

function adaptGlassesUpdateToNative(values: Partial<GlassesStatus>): Record<string, unknown> {
  const {wifi, hotspot, connection, ...rest} = values
  let update: Record<string, unknown> = {...rest}
  if (connection) {
    update = {
      ...update,
      ...adaptConnectionStatusToNative(connection),
    }
  }
  if (wifi?.state === "connected") {
    update = {
      ...update,
      wifiConnected: true,
      wifiSsid: wifi.ssid,
      wifiLocalIp: wifi.localIp ?? "",
    }
  } else if (wifi?.state === "disconnected") {
    update = {
      ...update,
      wifiConnected: false,
      wifiSsid: "",
      wifiLocalIp: "",
    }
  }
  if (hotspot?.state === "enabled") {
    update = {
      ...update,
      hotspotEnabled: true,
      hotspotSsid: hotspot.ssid,
      hotspotPassword: hotspot.password,
      hotspotGatewayIp: hotspot.localIp,
      hotspotFrequency: hotspot.frequency ?? 0,
    }
  } else if (hotspot?.state === "disabled") {
    update = {
      ...update,
      hotspotEnabled: false,
      hotspotSsid: "",
      hotspotPassword: "",
      hotspotGatewayIp: "",
      hotspotFrequency: 0,
    }
  }
  return update
}

// Add helper methods to the module
const nativeGetGlassesStatus = NativeBluetoothSdkModule.getGlassesStatus.bind(
  NativeBluetoothSdkModule,
) as () => MaybePromise<GlassesStatus>
NativeBluetoothSdkModule.getGlassesStatus = function () {
  return Promise.resolve(nativeGetGlassesStatus())
}

const nativeGetBluetoothStatus = NativeBluetoothSdkModule.getBluetoothStatus.bind(
  NativeBluetoothSdkModule,
) as () => MaybePromise<BluetoothStatus>
NativeBluetoothSdkModule.getBluetoothStatus = function () {
  return Promise.resolve(nativeGetBluetoothStatus())
}

const nativeGetDefaultDevice = NativeBluetoothSdkModule.getDefaultDevice.bind(
  NativeBluetoothSdkModule,
) as () => MaybePromise<Device | null>
NativeBluetoothSdkModule.getDefaultDevice = function () {
  return Promise.resolve(nativeGetDefaultDevice())
}

const nativeSetMicState = NativeBluetoothSdkModule.setMicState.bind(NativeBluetoothSdkModule) as (
  enabled: boolean,
  useGlassesMic: boolean,
  sendTranscript: boolean,
  sendLc3Data: boolean,
) => MaybePromise<void>

const nativeDisplayText = NativeBluetoothSdkModule.displayText.bind(NativeBluetoothSdkModule) as (
  text: string,
  x: number,
  y: number,
  size: number,
) => MaybePromise<void>

NativeBluetoothSdkModule.updateGlasses = function (values: Partial<GlassesStatus>) {
  return this.update("glasses", adaptGlassesUpdateToNative(values))
}

NativeBluetoothSdkModule.updateBluetoothSettings = function (values: BluetoothSettingsUpdate) {
  return this.update("bluetooth", values)
}

NativeBluetoothSdkModule.displayText = function (text: string, x?: number, y?: number, size?: number) {
  return Promise.resolve(nativeDisplayText(text, x ?? 0, y ?? 0, size ?? 24))
}

NativeBluetoothSdkModule.setBrightness = function (level: number, autoMode?: boolean | null) {
  return this.updateBluetoothSettings({
    ...(autoMode == null ? {} : {auto_brightness: autoMode}),
    brightness: level,
  })
}

NativeBluetoothSdkModule.setAutoBrightness = function (enabled: boolean) {
  return this.updateBluetoothSettings({auto_brightness: enabled})
}

NativeBluetoothSdkModule.setDashboardPosition = function (height: number, depth: number) {
  return this.updateBluetoothSettings({
    dashboard_height: height,
    dashboard_depth: depth,
  })
}

NativeBluetoothSdkModule.setDashboardMenu = function (items: DashboardMenuItem[]) {
  return this.updateBluetoothSettings({menu_apps: items.map(dashboardMenuItemToNative)})
}

NativeBluetoothSdkModule.setCalendarEvents = function (events: CalendarEvent[]) {
  return this.updateBluetoothSettings({calendar_events: events})
}

NativeBluetoothSdkModule.setHeadUpAngle = function (angleDegrees: number) {
  return this.updateBluetoothSettings({head_up_angle: angleDegrees})
}

NativeBluetoothSdkModule.setImuEnabled = function (enabled: boolean) {
  return this.updateBluetoothSettings({imu_enabled: enabled})
}

NativeBluetoothSdkModule.setScreenDisabled = function (disabled: boolean) {
  return this.updateBluetoothSettings({screen_disabled: disabled})
}

NativeBluetoothSdkModule.setVoiceActivityDetectionEnabled = function (enabled: boolean) {
  return this.updateBluetoothSettings({voice_activity_detection_enabled: enabled})
}

NativeBluetoothSdkModule.setLoudnessGateEnabled = function (enabled: boolean) {
  return this.updateBluetoothSettings({loudness_gate_enabled: enabled})
}

NativeBluetoothSdkModule.setWearDetectionEnabled = function (enabled: boolean) {
  return this.updateBluetoothSettings({wear_detection_enabled: enabled})
}

NativeBluetoothSdkModule.setUnwornPowerOffEnabled = function (enabled: boolean) {
  return this.updateBluetoothSettings({unworn_power_off_enabled: enabled})
}

NativeBluetoothSdkModule.setMicTuning = function (tuning: MicTuning | null) {
  // `{}` rather than null: the store drops null writes, and the native side
  // reads an empty object as "no overrides" and sends an explicit reset.
  return this.updateBluetoothSettings({mic_tuning: tuning ?? {}})
}

const nativeMicModule = NativeBluetoothSdkModule as unknown as Record<string, unknown>
NativeBluetoothSdkModule.requestMicTuningState = bindNativeMethod<() => Promise<void>>(
  nativeMicModule,
  "requestMicTuningState",
)
NativeBluetoothSdkModule.setMicRmsTelemetry = bindNativeMethod<(enabled: boolean) => Promise<void>>(
  nativeMicModule,
  "setMicRmsTelemetry",
)

const nativeSetCameraFov = bindNativeMethod<(fov: CameraFovSetting) => MaybePromise<CameraFovResult>>(
  NativeBluetoothSdkModule as unknown as Record<string, unknown>,
  "setCameraFov",
)
NativeBluetoothSdkModule.setCameraFov = function (request: CameraFovRequest) {
  const setting = normalizeCameraFov(request)
  return Promise.resolve(nativeSetCameraFov(setting))
}

const nativeSetCameraFovOverride = bindNativeMethod<
  (request: CameraFovSetting & {leaseId: string; ttlMs: number}) => MaybePromise<CameraFovResult>
>(NativeBluetoothSdkModule as unknown as Record<string, unknown>, "setCameraFovOverride")
NativeBluetoothSdkModule.setCameraFovOverride = function (request: CameraFovOverrideRequest) {
  const setting = normalizeCameraFov(request)
  const requestedTtl =
    typeof request.ttlMs === "number" && Number.isFinite(request.ttlMs) && request.ttlMs > 0
      ? Math.round(request.ttlMs)
      : 300_000
  return Promise.resolve(
    nativeSetCameraFovOverride({
      ...setting,
      leaseId: request.leaseId,
      ttlMs: Math.min(requestedTtl, 600_000),
    }),
  )
}

NativeBluetoothSdkModule.setMicState = function (
  enabled: boolean,
  useGlassesMic?: boolean,
  sendTranscript?: boolean,
  sendLc3Data?: boolean,
) {
  return Promise.resolve(
    nativeSetMicState(enabled, useGlassesMic ?? true, sendTranscript ?? false, sendLc3Data ?? false),
  )
}

NativeBluetoothSdkModule.setPreferredMic = function (preferredMic: MicPreference) {
  return this.updateBluetoothSettings({preferred_mic: preferredMic})
}

NativeBluetoothSdkModule.onGlassesStatus = function (callback: GlassesListener) {
  const subscription = this.addListener("glasses_status", callback)
  return () => subscription.remove()
}

NativeBluetoothSdkModule.onBluetoothStatus = function (callback: BluetoothStatusListener) {
  const subscription = this.addListener("bluetooth_status", callback)
  return () => subscription.remove()
}

const nativeConnectDefault = NativeBluetoothSdkModule.connectDefault.bind(NativeBluetoothSdkModule)
NativeBluetoothSdkModule.connectDefault = function (options?: ConnectOptions) {
  if (!options) {
    return nativeConnectDefault()
  }
  return this.connectDefaultWithOptions({...DEFAULT_CONNECT_OPTIONS, ...options})
}

NativeBluetoothSdkModule.connect = function (device: Device, options?: ConnectOptions) {
  return this.connectWithOptions(device, {...DEFAULT_CONNECT_OPTIONS, ...options})
}

const nativeStopScan = NativeBluetoothSdkModule.stopScan.bind(NativeBluetoothSdkModule)
const activeScanCancellations = new Set<() => Promise<void>>()
NativeBluetoothSdkModule.stopScan = async function () {
  if (activeScanCancellations.size === 0) return nativeStopScan()
  await Promise.all([...activeScanCancellations].map((cancel) => cancel()))
}

NativeBluetoothSdkModule.scan = async function (modelOrOptions: DeviceModel | ScanOptions, options?: ScanModelOptions) {
  if (activeScanCancellations.size > 0) await this.stopScan()
  const scanOptions = normalizeScanArgs(modelOrOptions, options)
  const timeoutMs = normalizeTimeoutMs(scanOptions.timeoutMs ?? scanOptions.timeout, DEFAULT_SCAN_TIMEOUT_MS)
  const session = createScanSession(
    {
      start: (model) => this.startScan(model),
      stop: nativeStopScan,
      subscribe: (onResults) =>
        this.onBluetoothStatus((status) => {
          if (Array.isArray(status.searchResults)) onResults(searchResultsForModel(status, scanOptions.model))
        }),
      getResults: async () => searchResultsForModel(await this.getBluetoothStatus(), scanOptions.model),
      // Older native binaries simply omit diagnostics until the host is rebuilt.
      getDiagnostic:
        typeof this.getScanDiagnostic === "function" ? () => this.getScanDiagnostic!(scanOptions.model) : undefined,
    },
    {...scanOptions, timeoutMs},
  )
  activeScanCancellations.add(session.cancel)
  try {
    return await session.result
  } finally {
    activeScanCancellations.delete(session.cancel)
  }
}

const nativeRequestPhoto = NativeBluetoothSdkModule.uploadPhoto.bind(NativeBluetoothSdkModule)
NativeBluetoothSdkModule.uploadPhoto = function (params: PhotoUploadParams) {
  return nativeRequestPhoto(photoUploadParamsForNative(params) as unknown as PhotoUploadParams)
}

const nativeModule = NativeBluetoothSdkModule as unknown as Record<string, unknown>
const nativeCapturePhoto = bindNativeMethod<(params: Record<string, unknown>) => Promise<string>>(
  nativeModule,
  "capturePhoto",
)
const nativeSubscribeButtonPhotos = bindNativeMethod<(params: Record<string, unknown> | null) => Promise<void>>(
  nativeModule,
  "subscribeButtonPhotos",
)
const nativePhotoCaptureStage = bindNativeMethod<(requestId: string, stage: string) => Promise<unknown>>(
  nativeModule,
  "photoCaptureStage",
)
const nativeReleasePhotoCapture = bindNativeMethod<(requestId: string) => Promise<void>>(
  nativeModule,
  "releasePhotoCapture",
)
const nativeMakePhotoThumbnail = bindNativeMethod<(fileUri: string) => Promise<Record<string, unknown> | null>>(
  nativeModule,
  "makePhotoThumbnail",
)

/** A thumbnail as the native SDKs give it, or undefined when there is none. */
export function photoThumbnailOf(value: unknown): PhotoThumbnail | undefined {
  if (!value || typeof value !== "object") return undefined
  const t = value as Record<string, unknown>
  if (typeof t.fileUri !== "string" || !t.fileUri || typeof t.width !== "number" || typeof t.height !== "number") {
    return undefined
  }
  return {
    fileUri: t.fileUri,
    width: t.width,
    height: t.height,
    mimeType: typeof t.mimeType === "string" ? t.mimeType : "image/jpeg",
    size: typeof t.size === "number" ? t.size : -1,
  }
}

NativeBluetoothSdkModule.makePhotoThumbnail = async function (fileUri: string): Promise<PhotoThumbnail | null> {
  return photoThumbnailOf(await nativeMakePhotoThumbnail(fileUri)) ?? null
}

/** Each stage is a promise the caller may never await: none of them is an unhandled rejection. */
function quiet<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined)
  return promise
}

NativeBluetoothSdkModule.takePhoto = async function (params: PhotoCaptureParams): Promise<PhotoTaken> {
  const capture = NativeBluetoothSdkModule.capturePhoto({...params, preview: false})
  try {
    return await capture.photo()
  } finally {
    void capture.release().catch(() => undefined)
  }
}

/** The settings of one capture, as the native module takes them. */
function captureParamsForNative(params: CapturePhotoParams): Record<string, string | number | boolean> {
  return {
    ...photoCaptureParamsForNative(params),
    ...(params.preview ? {preview: true} : {}),
    ...(params.queue ? {queue: true} : {}),
  }
}

NativeBluetoothSdkModule.capturePhoto = function (params: CapturePhotoParams): PhotoCapture {
  const requestId =
    params.requestId?.trim() || `photo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const started = quiet(nativeCapturePhoto({...captureParamsForNative(params), requestId}))
  return captureHandle(requestId, started, params.preview === true)
} as BluetoothSdkInternalModule["capturePhoto"]

NativeBluetoothSdkModule.buttonCapture = (requestId: string, preview: boolean) =>
  captureHandle(requestId, Promise.resolve(), preview)

NativeBluetoothSdkModule.subscribeButtonPhotos = (params: CapturePhotoParams | null) =>
  nativeSubscribeButtonPhotos(params && captureParamsForNative(params))

let buttonPhotoSubscription: object | null = null
NativeBluetoothSdkModule.onButtonPhoto = function (
  params: CapturePhotoParams,
  handler: (capture: PhotoCapture) => void,
) {
  const mine = {}
  buttonPhotoSubscription = mine
  const presses = NativeBluetoothSdkModule.addListener("button_press", (press) => {
    if (buttonPhotoSubscription !== mine) return
    if (press.photo) handler(NativeBluetoothSdkModule.buttonCapture(press.photo, params.preview === true))
    // The glasses took none: the phone asks for it, queued behind the last press's as the glasses queue their own.
    else if (press.pressType === "short" && !press.local)
      handler(NativeBluetoothSdkModule.capturePhoto({...params, queue: true, requestId: undefined}))
  })
  quiet(NativeBluetoothSdkModule.subscribeButtonPhotos(params))
  return {
    remove() {
      presses.remove()
      if (buttonPhotoSubscription !== mine) return
      buttonPhotoSubscription = null
      quiet(NativeBluetoothSdkModule.subscribeButtonPhotos(null))
    },
  }
} as BluetoothSdkInternalModule["onButtonPhoto"]

/** A native capture's stages. */
function captureHandle(requestId: string, started: Promise<unknown>, withPreview: boolean): PhotoCapture {
  const stage = (name: "captured" | "preview" | "photo") =>
    quiet(started.then(() => nativePhotoCaptureStage(requestId, name)))
  // The native capture's photo: the transport's file, on its file route (Wi-Fi, then Bluetooth).
  const fetchPhoto = () =>
    stage("photo").then((value): PhotoTaken => {
      const response = value as PhotoSuccessResponseEvent & {thumbnail?: unknown}
      // The native capture makes the thumbnail when the photo arrives.
      const thumbnail = photoThumbnailOf(response.thumbnail)
      return {
        requestId,
        fileUri: response.photoUrl ?? "",
        mimeType: response.contentType || "image/jpeg",
        size: response.fileSizeBytes ?? -1,
        ...(thumbnail ? {thumbnail} : {}),
      }
    })
  // Each stage is asked for when first awaited, once.
  let captured: Promise<void> | undefined
  let preview: Promise<PhotoPreview> | undefined
  let photo: Promise<PhotoTaken> | undefined
  const capture: PhotoCapture = {
    requestId,
    get captured() {
      return (captured ??= quiet(stage("captured").then(() => undefined)))
    },
    photo: () => (photo ??= fetchPhoto()),
    release: () => started.then(() => nativeReleasePhotoCapture(requestId)),
  }
  // Without `preview: true` the glasses send none, and the capture has no preview.
  if (!withPreview) return capture
  return Object.defineProperty(capture, "preview", {
    enumerable: true,
    get: () => (preview ??= stage("preview") as Promise<PhotoPreview>),
  }) as PhotoCaptureWithPreview
}

const nativeWarmUpCamera = NativeBluetoothSdkModule.warmUpCamera.bind(NativeBluetoothSdkModule)
NativeBluetoothSdkModule.warmUpCamera = function (params: WarmUpCameraParams) {
  return nativeWarmUpCamera(warmUpCameraParamsForNative(params) as unknown as WarmUpCameraParams)
}

const nativeStartStream = bindNativeMethod<(params: StreamStartRequest) => Promise<StreamStatusEvent>>(
  NativeBluetoothSdkModule as unknown as Record<string, unknown>,
  "startStream",
)
NativeBluetoothSdkModule.startStream = function (params: StreamStartRequest) {
  return nativeStartStream(streamRequestParamsForNative(params) as unknown as StreamStartRequest)
}

const nativeWearModule = NativeBluetoothSdkModule as unknown as Record<string, unknown>
NativeBluetoothSdkModule.setUnwornPowerOffTimeout = bindNativeMethod<(ms: number) => Promise<number>>(
  nativeWearModule,
  "setUnwornPowerOffTimeout",
)
const nativeGetWearStatus = bindNativeMethod<() => MaybePromise<WearStatus>>(nativeWearModule, "getWearStatus")
NativeBluetoothSdkModule.getWearStatus = function () {
  return Promise.resolve(nativeGetWearStatus())
}
const nativeGetWearSettings = bindNativeMethod<() => MaybePromise<Record<string, unknown>>>(
  nativeWearModule,
  "getWearSettings",
)
NativeBluetoothSdkModule.getWearSettings = function () {
  return Promise.resolve(nativeGetWearSettings()).then(wearSettingsFromNative)
}
NativeBluetoothSdkModule.queryWearState = bindNativeMethod<() => Promise<void>>(nativeWearModule, "queryWearState")
NativeBluetoothSdkModule.setWearReporting = bindNativeMethod<(enabled: boolean) => Promise<void>>(
  nativeWearModule,
  "setWearReporting",
)
NativeBluetoothSdkModule.setWearTuning = bindNativeMethod<
  (intervalMs: number, count: number, majority: number) => Promise<void>
>(nativeWearModule, "setWearTuning")
NativeBluetoothSdkModule.requestWearTuning = bindNativeMethod<() => Promise<void>>(
  nativeWearModule,
  "requestWearTuning",
)
NativeBluetoothSdkModule.resetWearTuning = bindNativeMethod<() => Promise<void>>(nativeWearModule, "resetWearTuning")

NativeBluetoothSdkModule.sendBesCrashReported = bindNativeMethod<
  (incidentKey: string, reportId: string) => Promise<void>
>(NativeBluetoothSdkModule as unknown as Record<string, unknown>, "sendBesCrashReported")

export default NativeBluetoothSdkModule
export const BluetoothSdk = NativeBluetoothSdkModule as BluetoothSdkInternalModule
