/**
 * Audio cloud uplink — engine-owned. Subscribes to the glasses' `mic_lc3` BLE frames
 * and forwards each one to the v2 cloud session (`cloud.sendAudioFrame`), gated on the
 * cloud being connected AND having active audio subscriptions so we don't burn the
 * UDP/encrypt path when nothing upstream is listening.
 *
 * This is the device→cloud audio data-plane for the v2 runtime. It used to live in the
 * host's MantleManager `mic_lc3` handler (the "cloud fork"); moved here so ANY host —
 * including a bare OEM that never runs the v1 SocketComms plane — gets cloud
 * transcription/translation, not just the first-party Mentra app.
 *
 * The old v1 UDP/SocketComms upload legs were removed; MantleManager only keeps
 * host-side debug mic-activity tracking and on-device PCM fan-out.
 *
 * Speech gate: the cloud only transcribes and translates (its only audio
 * subscriptions), and Soniox bills every second a stream is open, silence
 * included. So while the phone's speech detector (SpeechActivityService, Silero)
 * hears nobody, frames are held back: the cloud sees no audio and closes its
 * stream. Speech sends the last `preRollMs` of audio first, so first words
 * aren't clipped, and the gate stays open `hangoverMs` after the detector hears
 * silence. The gate is on unless the live session's `connection.ack.speechGate`
 * turns it off (the Runtime's kill switch) or this phone's
 * `cloud_speech_gate_enabled` setting does; it sends everything when the
 * detector can't run. It touches nothing but this
 * uplink: raw audio for miniapps, recording, calls, the wake word and on-device
 * transcription read the same audio natively or through `mic_pcm`, ungated.
 *
 * Started by `engine.start()`. Idempotent.
 */
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import type {SpeechGateConfig} from "@mentra/cloud-protocol"

import {cloudClientService} from "./CloudClientService"
import {DEFAULT_SPEECH_GATE_OPTIONS, SpeechGate, type SpeechGateOptions} from "./SpeechGate"
import {speechActivityService} from "./SpeechActivityService"

const LOG_TAG = "CLOUD_SPEECH_GATE"
/** Bounds on what the cloud may ask for, so a bad env value can't hold minutes of audio or never close. */
const MAX_PRE_ROLL_MS = 5_000
const MAX_HANGOVER_MS = 10_000

let sub: {remove: () => void} | null = null
let unsubscribers: Array<() => void> = []
const suppressionSources = new Set<string>()
const gate = new SpeechGate<Uint8Array>()
/** Whether the last frame went out through an open gate (for transition logs). */
let gateWasOpen = false

/**
 * Keep the glasses LC3 transport alive while dropping mic audio before cloud
 * STT. Sources are reference-counted by id so overlapping playback cannot
 * reopen the uplink until every active source has released.
 *
 * Suppression is global to the uplink: one source silences STT for every app.
 * That is why no platform path arms it any more (spoken TTS used to, which made
 * every assistant reply punch a hole in Live Translation and Captions). The
 * mechanism stays because it is the right primitive for an explicit,
 * caller-scoped mute; see OS-1741 for the per-app opt-in that will use it.
 */
export function setAudioCloudUplinkSuppressed(sourceId: string, suppressed: boolean): void {
  if (suppressed) suppressionSources.add(sourceId)
  else suppressionSources.delete(sourceId)
}

function clampMs(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(0, Math.round(value)))
}

/**
 * The gate's settings when it should run, or null to send every frame. The phone's own
 * `cloud_speech_gate_enabled` switch is already applied by `getSpeechGate()`.
 */
export function speechGatePolicy(
  remote: SpeechGateConfig | null = cloudClientService.getSpeechGate(),
): Required<Pick<SpeechGateOptions, "preRollMs" | "hangoverMs">> | null {
  if (!remote?.enabled) return null
  return {
    preRollMs: clampMs(remote.preRollMs, DEFAULT_SPEECH_GATE_OPTIONS.preRollMs, MAX_PRE_ROLL_MS),
    hangoverMs: clampMs(remote.hangoverMs, DEFAULT_SPEECH_GATE_OPTIONS.hangoverMs, MAX_HANGOVER_MS),
  }
}

/** Ask for the speech detector only while the gate would use it: gate allowed and the cloud wants audio. */
function refreshDetectorDemand(policy = speechGatePolicy()): void {
  speechActivityService.setDemand("cloud-uplink", policy !== null && cloudClientService.hasAudioSubscriptions())
}

function canSendToCloud(): boolean {
  return suppressionSources.size === 0 && cloudClientService.isConnected() && cloudClientService.hasAudioSubscriptions()
}

/** Forget held audio, keeping the detector's current verdict (it reports only transitions). */
function resetGate(now: number): void {
  gate.reset()
  gate.setSpeaking(speechActivityService.speaking, now)
  gateWasOpen = false
}

function handleFrame(lc3: Uint8Array, now: number): void {
  if (!canSendToCloud()) {
    // Nothing held now may be sent later: it would arrive out of place after the gap. The detector's verdict
    // stays, though: it reports only transitions, so talk that runs on through a reconnect must open the gate.
    resetGate(now)
    return
  }
  const policy = speechGatePolicy()
  refreshDetectorDemand(policy)
  const status = speechActivityService.status
  if (!policy || (status !== "on" && status !== "starting")) {
    for (const frame of gate.bypass(lc3, now)) cloudClientService.sendAudioFrame(frame)
    return
  }
  gate.configure(policy)
  const held = gate.buffered
  const out = gate.push(lc3, now)
  const open = out.length > 0
  if (open !== gateWasOpen) {
    console.log(
      open
        ? `${LOG_TAG}: speech, sending (pre-roll ${held} frames, ${policy.preRollMs} ms max)`
        : `${LOG_TAG}: silence, holding audio back (hangover ${policy.hangoverMs} ms over)`,
    )
    gateWasOpen = open
  }
  for (const frame of out) cloudClientService.sendAudioFrame(frame)
}

export function startAudioCloudUplink(): void {
  if (sub) return
  resetGate(Date.now())
  unsubscribers = [
    // The detector reads false while it isn't running; what the gate holds then goes out with the next frame.
    speechActivityService.onChange(() => gate.setSpeaking(speechActivityService.speaking, Date.now())),
    // Release the detector when the cloud stops wanting audio (the mic then sends no frames to notice it by).
    cloudClientService.onAudioSubscriptionsChange(() => refreshDetectorDemand()),
    cloudClientService.onConnectionChange(() => refreshDetectorDemand()),
  ]
  sub = BluetoothSdk.addListener("mic_lc3", (event) => {
    handleFrame(new Uint8Array(event.lc3), Date.now())
  })
}

export function stopAudioCloudUplink(): void {
  sub?.remove()
  sub = null
  for (const unsubscribe of unsubscribers) unsubscribe()
  unsubscribers = []
  speechActivityService.setDemand("cloud-uplink", false)
  gate.reset()
  gateWasOpen = false
  suppressionSources.clear()
}
