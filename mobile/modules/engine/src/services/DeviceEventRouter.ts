/**
 * Device-event router — engine-owned. Subscribes to the inbound native BLE/device
 * events and routes them into the engine runtime: device stores, the process event
 * bus, the photo/stream coordinators, and local miniapps (via forwardEvent).
 *
 * Why this exists: engine owns the stores, coordinators, miniapp runtime, and facades,
 * but it never *subscribed to the device* for most events — the host MantleManager was
 * still the event router the whole runtime secretly depended on. So a bare OEM that
 * imported engine + called engine.start() got a connected runtime with almost no device
 * data flowing in (no miniapp input, dead gallery sync, starved coordinators). This
 * service moves those inbound bridges into engine so ANY host gets them.
 *
 * Scope: the engine legs only. The Cloud V1 relays that used to live beside them in
 * MantleManager (touch→cloud, the cloud-SDK stream/photo legs, etc.) were deleted with
 * Cloud V1 app end-of-life.
 *
 * Started by `engine.start()`. Idempotent.
 */
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import {shallow} from "zustand/shallow"

import audioPlaybackService from "./AudioPlaybackService"
import {wakeWordService} from "./WakeWordService"
import {
  isWakeWordHandler,
  onWakeWordEngineChange,
  onWakeWordKeywordsChange,
  wakeWordHandlerPackage,
} from "./wakeWordDevelopment"
import localMiniappRuntime from "./LocalMiniappRuntime"
import localSttFallbackCoordinator from "./LocalSttFallbackCoordinator"
import {phonePhotoCoordinator} from "./PhonePhotoCoordinator"
import {phoneStreamCoordinator} from "./PhoneStreamCoordinator"
import {isGlassesConnected} from "./GlassesReadiness"
import {miniappWearData} from "./MiniappWear"
import {useGlassesStore} from "../stores/glasses"
import {useAppStatusStore} from "../stores/apps"
import {startPairingProjection, stopPairingProjection} from "./PairingProjection"
import GlobalEventEmitter from "../utils/GlobalEventEmitter"

let subs: Array<{remove: () => void}> = []
let routerRun = 0

export function startDeviceEventRouter(): void {
  if (subs.length) return
  const run = ++routerRun

  // --- device state → engine stores ---

  // Standalone WiFi status → glasses store.
  subs.push(
    BluetoothSdk.addListener("wifi_status_change", (event) => {
      const {type: _type, ...wifi} = event
      useGlassesStore.getState().setGlassesInfo({wifi})
    }),
  )

  // Forward glasses Wi-Fi to miniapps (session.glasses.onWifi) from the STORE — the
  // single source of truth — so every path converges here: wifi_status_change,
  // onGlassesStatus, and BLE disconnect. Effective connectivity requires the glasses
  // to be connected AND on Wi-Fi, so a disconnect correctly flips `connected` false.
  // `linkConnected` carries the BLE leg on its own so a miniapp can tell "glasses
  // out of Bluetooth range" from "glasses on Bluetooth but off Wi-Fi" — the two
  // need opposite recoveries (wait vs. open Wi-Fi setup).
  subs.push({
    remove: useGlassesStore.subscribe(
      (s) => {
        const linkConnected = isGlassesConnected(s.connection)
        const connected = linkConnected && s.wifi.state === "connected"
        // ssid/localIp describe how to reach the glasses over Wi-Fi, so they are
        // only meaningful under effective connectivity. Gate them on `connected`
        // (not raw wifi.state) so a BLE drop with a stale "connected" Wi-Fi leg
        // never hands miniapps an unreachable address.
        return {
          connected,
          linkConnected,
          ssid: linkConnected && s.wifi.state === "connected" ? s.wifi.ssid : undefined,
          localIp: linkConnected && s.wifi.state === "connected" ? s.wifi.localIp : undefined,
        }
      },
      (wifi) => localMiniappRuntime.forwardEvent("glasses_wifi", wifi),
      {equalityFn: shallow},
    ),
  })

  // Wear settings → glasses store. The state itself arrives in glasses_status (wearState).
  let heardWearSettings = false
  subs.push(
    BluetoothSdk.addListener("wear_settings", (settings) => {
      heardWearSettings = true
      useGlassesStore.getState().setGlassesInfo({wearSettings: settings})
    }),
  )
  // Inside then: a native build without the method rejects here rather than throwing out of start.
  void Promise.resolve()
    .then(() => BluetoothSdk.getWearSettings())
    .then((settings) => {
      // An event of this run that came first is as new or newer; a value left from an earlier
      // run is not, so the getter replaces it.
      if (run === routerRun && !heardWearSettings) {
        useGlassesStore.getState().setGlassesInfo({wearSettings: settings})
      }
    })
    .catch((error) => console.warn("DeviceEventRouter: getWearSettings failed", error))

  // Forward wear state and settings to miniapps (session.glasses.onWearState) from the store, on
  // every change of either; the runtime sends the same derivation as the snapshot on subscribe.
  subs.push({
    remove: useGlassesStore.subscribe(
      miniappWearData,
      (wear) => localMiniappRuntime.forwardEvent("glasses_wear", {...wear, timestamp: Date.now()}),
      {equalityFn: shallow},
    ),
  })

  // Incremental battery status → glasses store + local miniapps.
  subs.push(
    BluetoothSdk.addListener("battery_status", (event) => {
      const state = useGlassesStore.getState()
      state.setBatteryInfo(event.level, event.charging, state.caseBatteryLevel, state.caseCharging)
      localMiniappRuntime.forwardEvent("glasses_battery_update", {
        type: "glasses_battery_update",
        level: event.level,
        charging: event.charging,
        timestamp: event.timestamp ?? Date.now(),
      })
    }),
  )

  // Hotspot status → glasses store + event bus. engine's own gallerySyncService listens
  // on the bus for these, so without this bridge engine's gallery sync is dead.
  subs.push(
    BluetoothSdk.addListener("hotspot_status_change", (event) => {
      const enabled = event.state === "enabled"
      const ssid = enabled ? event.ssid : ""
      const password = enabled ? event.password : ""
      const localIp = enabled ? event.localIp : ""
      useGlassesStore.getState().setHotspotInfo(enabled, ssid, password, localIp)
      GlobalEventEmitter.emit("hotspot_status_change", {enabled, ssid, password, local_ip: localIp})
    }),
  )
  subs.push(
    BluetoothSdk.addListener("hotspot_error", (event) => {
      GlobalEventEmitter.emit("hotspot_error", {error_message: event.errorMessage, timestamp: event.timestamp})
    }),
  )

  // Glasses gallery content counts → event bus (consumed by gallerySyncService).
  subs.push(
    BluetoothSdk.addListener("gallery_status", (event) => {
      GlobalEventEmitter.emit("gallery_status", {
        photos: event.photos,
        videos: event.videos,
        total: event.total,
        has_content: event.hasContent,
        camera_busy: event.cameraBusy,
      })
    }),
  )

  // Identity echo, pairing state and audio setup → stores (shared with the standalone pairing flow).
  startPairingProjection()

  // --- coordinators (owns()-gated) ---

  // Phone-owned photo errors settle the in-flight long-poll fast (vs. timeout).
  // Non-owned photo responses used to forward to the Cloud V1 photo pipeline via
  // restComms; that relay was removed with Cloud V1 app end-of-life, so they drop.
  // Wire v2 sends a short 4-hex BLE requestId; the coordinator maps it back to
  // the cloud requestId (resolveCloudRequestId) before ownership checks.
  subs.push(
    BluetoothSdk.addListener("photo_response", (event) => {
      const cloudRequestId = event.requestId ? phonePhotoCoordinator.resolveCloudRequestId(event.requestId) : ""
      if (cloudRequestId && phonePhotoCoordinator.owns(cloudRequestId)) {
        if (event.state === "error") {
          phonePhotoCoordinator.handlePhotoError(
            event.requestId ?? cloudRequestId,
            event.errorCode ?? "GLASSES_ERROR",
            event.errorMessage ?? "Glasses reported an error",
          )
        }
      }
    }),
  )

  // Phone-owned stream status → the stream coordinator. The Cloud V1 relay
  // for non-owned streams was removed with Cloud V1 app end-of-life.
  subs.push(
    BluetoothSdk.addListener("stream_status", (event) => {
      if (
        (event.streamId && phoneStreamCoordinator.owns(event.streamId)) ||
        (!event.streamId && event.kind === "snapshot" && event.terminal === true)
      ) {
        phoneStreamCoordinator.handleGlassesStatus(event)
      }
    }),
  )

  // --- device input → local miniapps (forwardEvent is subscriber-gated; a no-op when
  // no miniapp listens). The v1 SocketComms cloud legs for these were removed with
  // the Cloud V1 ripout. ---

  subs.push(
    BluetoothSdk.addListener("button_press", (event) => {
      localMiniappRuntime.forwardEvent("button_press", event)
    }),
  )
  subs.push(
    BluetoothSdk.addListener("touch_event", (event) => {
      localMiniappRuntime.forwardEvent("touch_event", event)
    }),
  )
  // G2 IMU accelerometer — payload already matches the miniapp AccelData shape.
  subs.push(
    BluetoothSdk.addListener("accel_event", (event) => {
      localMiniappRuntime.forwardEvent("accel_event", {
        x: event.x,
        y: event.y,
        z: event.z,
        timestamp: typeof event.timestamp === "number" ? event.timestamp : Date.now(),
      })
    }),
  )
  // Head position — translate native {up:boolean} → SDK {position:"up"|"down"}.
  subs.push(
    BluetoothSdk.addListener("head_up", (event) => {
      localMiniappRuntime.forwardEvent("head_up", {position: event.up ? "up" : "down", timestamp: Date.now()})
    }),
  )
  // On-device "Hey Mentra" → every miniapp subscribed to the wake word. Warm
  // up the audio player on each detection so the next sound starts quickly.
  subs.push(
    BluetoothSdk.addListener("wake_word", (event) => {
      if (event.kind === "detected" && localMiniappRuntime.hasStreamSubscribers("wake_word")) {
        void audioPlaybackService.prepareForPlayback().catch((error) => {
          console.warn("Audio playback preparation after wake word failed", error)
        })
      }
      const forwarded = wakeWordService.onNativeEvent(event)
      if (!forwarded) return
      // Developer setting (dev builds only): detections go to one package alone; status still reaches everyone.
      const handler = forwarded.kind === "detected" ? wakeWordHandlerPackage() : null
      if (handler) {
        const sent = localMiniappRuntime.forwardEventTo("wake_word", forwarded, (appId) =>
          isWakeWordHandler(appId, handler),
        )
        console.log(
          `WAKE_WORD: routed detection to ${handler} only (${sent.length ? sent.join(", ") : "not subscribed"})`,
        )
        return
      }
      localMiniappRuntime.forwardEvent("wake_word", forwarded)
    }),
  )
  // Developer settings: new keywords.txt text, or another engine, reloads a running detector.
  subs.push({remove: onWakeWordKeywordsChange(() => wakeWordService.reload("keywords changed"))})
  subs.push({remove: onWakeWordEngineChange(() => wakeWordService.reload("engine changed"))})
  // Phone-side voice activity (native Silero) → `vad`, one event per start or
  // stop. Native counts a gap in microphone audio as silence.
  subs.push(
    BluetoothSdk.addListener("speech_activity", (event) => {
      localMiniappRuntime.forwardEvent("vad", {
        status: event.speaking,
        silentForMs: event.silentForMs,
        timestamp: event.timestamp,
      })
    }),
  )
  // On-device STT transcripts → local miniapps only while the local engine is
  // active (a localOnly or preferLocal listener, or the cloud fallback). The
  // runtime routes each listener to one source, so nothing arrives twice.
  // forwardEvent is subscriber-gated — a no-op when no miniapp listens.
  // (Was MantleManager.handle_local_transcription; its offline-captions display branch
  // went away with the pseudo captions renderer.)
  subs.push(
    BluetoothSdk.addListener("local_transcription", (event) => {
      if (!localSttFallbackCoordinator.isActive()) return
      const lang = event.transcribeLanguage ?? localSttFallbackCoordinator.getActiveLanguage() ?? "en-US"
      localMiniappRuntime.forwardEvent(`transcription:${lang}`, event, "local")
    }),
  )

  // --- glasses swipe-menu app launcher (G2) ---
  subs.push(
    BluetoothSdk.addListener("miniapp_selected", (event) => {
      const packageName = event.packageName as string
      if (!packageName) return
      const app = useAppStatusStore.getState().apps.find((a) => a.packageName === packageName)
      if (!app) return
      // Toggle: stop if running, else start.
      if (app.running) {
        useAppStatusStore.getState().stop(packageName)
      } else {
        // Picked from the glasses' own menu: a person's choice.
        useAppStatusStore.getState().start(app, {skipNavigation: true, trigger: "user"})
      }
    }),
  )
}

export function stopDeviceEventRouter(): void {
  routerRun++
  for (const sub of subs) sub.remove()
  subs = []
  stopPairingProjection()
}
