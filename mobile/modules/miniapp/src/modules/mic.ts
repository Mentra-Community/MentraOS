/**
 * @fileoverview MicModule — low-level audio input subscriptions.
 *
 * Mirrors cloud SDK v3's MicManager naming. Houses raw audio chunks + VAD;
 * transcription and translation hoisted to top-level (`session.transcription`
 * / `session.translation`) in the v3-alignment round so authors don't have to
 * mentally model "transcription is a microphone thing" — it's just a
 * top-level domain. This module was called `MicrophoneModule` /
 * `session.microphone` before that round.
 *
 * Audio *output* (TTS, file playback) lives on `session.speaker`.
 *
 * MICROPHONE permission must be declared in miniapp.json for any of these
 * subscriptions to succeed; the phone runtime rejects with
 * PERMISSION_NOT_DECLARED otherwise.
 */

import {MiniappRequestType, MiniappStreamType} from "../protocol"
import {MiniappSession} from "../session"
import type {AudioChunkData, UnsubscribeFn, VadData} from "./events"

/** @internal Which microphone a session wants. */
export type MicAcquireSource = "glasses" | "phone"

/** @internal What the session is for. The host maps this to hardware settings. */
export type MicAcquireUseCase = "voice_call" | "transcription" | "voice_assistant" | "diagnostic"

/** @internal A held microphone session. Release is idempotent. */
export interface MicLease {
  readonly sessionId: number
  release(): Promise<void>
}

/**
 * On-device wake-word ("Hey Mentra") event. It describes only the wake-word
 * model: `loading` while the phone loads it, `ready` once it is listening,
 * `detected` for each detection, and `error` when it cannot run (`message`
 * says why). The state of the on-device speech-to-text model is reported
 * separately by `session.transcription.onModelStatus`.
 */
export interface WakeWordEvent {
  kind: "loading" | "ready" | "detected" | "error"
  /** The phrase this event is about. Currently always "Hey Mentra". */
  phrase: string
  /** Unix epoch milliseconds. */
  timestamp: number
  /**
   * Why, for `loading` and `error`. For `detected`: what accepted it, for a
   * person to read, e.g. `path=spotter+verifier score=0.998 sensitivity=normal`.
   */
  message?: string
  /**
   * For `detected`: which stage accepted it: `"spotter+verifier"` (the keyword
   * spotter proposed it and the Hey Mentra model confirmed it),
   * `"verifier-alone"` (the Hey Mentra model was certain on its own) or
   * `"spotter"` (the spotter alone, a developer setting). Absent on hosts that
   * predate it.
   */
  path?: string
  /**
   * For `detected`: the Hey Mentra model's score, 0 to 1 (for `verifier-alone`,
   * the lowest of the frames that woke it). Absent when the model didn't score
   * it, and on hosts that predate it.
   */
  score?: number
  /**
   * For `detected`: the phrase was heard while the app's own speech played on
   * the phone's speaker, whose echo the phone mic's echo canceller was
   * removing. The phone drops detections over speech its microphone hears, so
   * this is how one arrives while a miniapp is speaking: the user talking over
   * it. The on-device transcript around it is the user's voice over the
   * canceller's residual echo, and can be garbled. Absent on hosts that predate
   * it.
   */
  duringOwnSpeech?: boolean
  /**
   * For `detected`: where the phrase began on the microphone timeline, the
   * `position` of `AudioChunkData`. A miniapp that keeps recent chunks finds
   * "Hey Mentra" in them however late the detection arrived. It is the keyword
   * spotter's timing of the phrase's first sound, within about 80 ms, so keep
   * a little audio before it. Absent on the `verifier-alone` path (the spotter
   * didn't time it), and on hosts that predate it.
   */
  phraseStartPosition?: number
}

/** How easily the on-device wake word wakes; see `mic.setWakeWordSensitivity`. */
export type WakeWordSensitivity = "low" | "normal" | "high"

/**
 * Raw detector values that replace the preset's (`mic.setWakeWordSensitivity`). Leave one out, or null, for the
 * preset's. The host keeps each in its range.
 */
export interface WakeWordOverrides {
  /** The score the verifier alone must reach on consecutive frames to wake, 0.90 to 0.999. */
  strongScore?: number | null
  /** How many consecutive 80 ms frames, 2 to 8. */
  strongFrames?: number | null
  /** How long after a wake another is ignored, 0 to 5000 ms. */
  cooldownMs?: number | null
}

export class MicModule {
  /** All active unsubscribe functions for stop() to tear down at once. */
  private readonly unsubs = new Set<UnsubscribeFn>()

  constructor(private readonly session: MiniappSession) {}

  /**
   * Subscribe to phone-side speech detection independently of the glasses'
   * VAD gate. No call to setVoiceActivityDetectionEnabled is needed.
   * One event when the user
   * starts speaking (`status: true`) and one when they stop (`status: false`,
   * with `silentForMs` saying how long the audio has already been quiet). A
   * gap in microphone audio counts as silence. Requires MICROPHONE permission.
   */
  onVoiceActivity(handler: (data: VadData) => void): UnsubscribeFn {
    return this.track(this.session._subscribe(MiniappStreamType.VAD, handler as (data: unknown) => void))
  }

  /**
   * Subscribe to the on-device "Hey Mentra" wake word. Every subscribed
   * miniapp receives every detection. You get the detector's current state
   * right away, then every change. The phone loads the wake-word model while
   * any miniapp subscribes and downloads it on first use. Requires MICROPHONE
   * permission.
   */
  onWakeWord(handler: (event: WakeWordEvent) => void): UnsubscribeFn {
    return this.track(this.session._subscribe(MiniappStreamType.WAKE_WORD, handler as (data: unknown) => void))
  }

  /**
   * Choose how easily the on-device "Hey Mentra" wakes: `"low"` asks the
   * detector to be surer (fewer false wakes, more misses), `"normal"` is the
   * default and `"high"` accepts weaker matches (fewer misses, more false
   * wakes). `overrides` replace single values of the preset. One setting for
   * the phone; the last call wins, and a call without an override clears it.
   * System miniapps only: the host rejects any other caller with
   * `NOT_PERMITTED`. Requires MICROPHONE permission. Rejects with
   * `NOT_IMPLEMENTED` on hosts that predate it.
   */
  async setWakeWordSensitivity(level: WakeWordSensitivity, overrides: WakeWordOverrides = {}): Promise<void> {
    if (level !== "low" && level !== "normal" && level !== "high")
      throw new RangeError('wake word sensitivity must be "low", "normal" or "high"')
    await this.session.sendRequest<void>({
      type: MiniappRequestType.MIC_SET_WAKE_WORD_SENSITIVITY,
      level,
      strongScore: overrides.strongScore ?? null,
      strongFrames: overrides.strongFrames ?? null,
      cooldownMs: overrides.cooldownMs ?? null,
    })
  }

  /** Subscribe to raw audio chunks in the phone's PCM/LC3 microphone format. */
  onAudioChunk(handler: (data: AudioChunkData) => void): UnsubscribeFn {
    return this.track(this.session._subscribe(MiniappStreamType.AUDIO_CHUNK, handler as (data: unknown) => void))
  }

  /**
   * Request glasses-side voice activity detection (GX8002) for this miniapp's
   * lifetime. Enabling is subject to the user's "Allow voice activity detection"
   * setting and continuous-audio requirements from other consumers. When disabled,
   * audio frames continue; the independent loudness gate can still silence quiet
   * input. The request is released when this miniapp disconnects.
   *
   * Resolution confirms the request. Raw PCM can still keep the hardware
   * gate off. Use onVoiceActivity for speech transitions.
   * Requires `MICROPHONE` in the miniapp manifest.
   */
  setVoiceActivityDetectionEnabled(enabled: boolean): Promise<void> {
    return this.session.sendRequest<void>({
      type: MiniappRequestType.MIC_SET_VAD_ENABLED,
      enabled,
    })
  }

  /**
   * Temporarily override the center-mic loudness gate ("Barrier") for this
   * miniapp's lifetime. It blocks quiet/self-talk audio independent of VAD.
   * The Mentra App's configured value is restored when this miniapp disconnects.
   *
   * Requires `MICROPHONE` in the miniapp manifest.
   */
  setLoudnessGateEnabled(enabled: boolean): Promise<void> {
    return this.session.sendRequest<void>({
      type: MiniappRequestType.MIC_SET_LOUDNESS_GATE_ENABLED,
      enabled,
    })
  }

  /**
   * Take a semantic microphone session.
   *
   * @internal Host-gated, not part of the documented miniapp surface. The
   * `voice_call` use case is restricted to an allowlist of packages and
   * `diagnostic` is engine-only; anything else is rejected with
   * `PERMISSION_DENIED`.
   *
   * You say what you are doing; the Mentra App decides what that requires of
   * the microphone hardware. There is deliberately no way to ask for a gain,
   * a gate, or a threshold from here.
   *
   * Ordering contract for a meeting: acquire *before* `meeting.join()`, and
   * release only *after* `meeting.leave()` resolves or after a terminal
   * meeting state arrives. Releasing earlier unpins the microphone while the
   * call is still reading it, and the call reports the wearer's microphone as
   * unavailable during what was a normal hang-up.
   *
   * Requires `MICROPHONE` in the miniapp manifest.
   */
  async acquire(options: {source: MicAcquireSource; useCase: MicAcquireUseCase}): Promise<MicLease> {
    const result = await this.session.sendRequest<{sessionId: number} | undefined>({
      type: MiniappRequestType.MIC_ACQUIRE,
      source: options.source,
      useCase: options.useCase,
    })
    // A host that predates this request resolves it with nothing rather than rejecting. Say so,
    // instead of throwing a destructuring error the caller cannot act on.
    if (typeof result?.sessionId !== "number") {
      throw new Error("This version of the Mentra App does not support microphone sessions")
    }
    const {sessionId} = result
    let released = false
    return {
      sessionId,
      release: async () => {
        if (released) return
        released = true
        await this.session.sendRequest<void>({
          type: MiniappRequestType.MIC_RELEASE,
          sessionId,
        })
      },
    }
  }

  /**
   * Tear down every subscription this module owns. Useful when a component
   * is unmounting and wants to free everything at once without tracking
   * individual unsubscribe functions.
   */
  stop(): void {
    for (const u of this.unsubs) {
      try {
        u()
      } catch {
        /* ignore */
      }
    }
    this.unsubs.clear()
  }

  /** True iff `MICROPHONE` is declared in the miniapp's manifest. */
  get hasPermission(): boolean {
    return this.session._hasManifestPermission("MICROPHONE")
  }

  // ------------------------------------------------------------------------

  private track(unsub: UnsubscribeFn): UnsubscribeFn {
    this.unsubs.add(unsub)
    return () => {
      this.unsubs.delete(unsub)
      unsub()
    }
  }
}
