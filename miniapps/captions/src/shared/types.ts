/**
 * Shared domain types referenced by BOTH the background JSContext and the UI
 * WebView. Both bundlers inline this file at build time, so there's no runtime
 * resolution across the boundary.
 *
 * Rule: anything that crosses the `mentra.send` / `session.ui.send` channel
 * boundary needs its payload shape declared here so each side sees the same
 * TypeScript type.
 *
 * These shapes mirror the cloud app's SSE message payloads (TranscriptsManager
 * broadcast / display preview / settings update) so the ported UI components
 * can stay byte-identical.
 */

export const CAPTION_TIMEOUT_OPTIONS_SECONDS = [3, 5, 10, 30, 40] as const
export const DEFAULT_CAPTION_TIMEOUT_SECONDS = 40

export type CaptionPosition = "top" | "bottom"

/** Caption settings — persisted in storage, mirrored to the UI. */
export interface CaptionSettings {
  /**
   * "auto" (the default): the person's language in the Mentra App, which transcription favors when Captions names no
   * language. Any other value is a language picked here to override it.
   */
  language: string
  languageHints: string[]
  useOfflineStt: boolean
  displayLines: number
  displayWidth: number
  captionPosition: CaptionPosition
  wordBreaking: boolean
  captionTimeoutSeconds: number
  /** The person's language in the Mentra App (`session.language`), shown for "auto"; null on Mentra Apps before 3.5. */
  myLanguage: string | null
}

/** Display capabilities needed by the settings UI. */
export interface CaptionsDisplayCapabilities {
  canPosition: boolean
}

/** A single transcript entry shown in the UI's transcript list. */
export interface Transcript {
  id: string
  utteranceId: string | null
  speaker: string
  text: string
  timestamp: number | null // Unix epoch ms — formatted client-side in user's timezone
  isFinal: boolean
}

/** The glasses display preview (what's currently rendered on the lenses). */
export interface DisplayPreview {
  text: string
  lines: string[]
  isFinal: boolean
  timestamp: number
}

export type CloudClientConnectionStatus = "connected" | "connecting" | "reconnecting" | "disconnected"
export type CloudClientAudioTransport = "udp" | "ws" | "offline" | "none"

/** Phone-owned cloud-client status surfaced through session.cloud. */
export interface CloudClientStatus {
  status: CloudClientConnectionStatus
  audioTransport: CloudClientAudioTransport
}

/**
 * The phone's on-device speech model, as it serves this miniapp's offline
 * captions (session.transcription.onModelStatus). `unavailable` with a
 * `reason` means offline captions get no text, e.g. no on-device model for
 * the caption language.
 */
export interface OfflineModelStatus {
  /** BCP-47 language of the model picked on the phone's Speech page. */
  language: string
  state: "downloading" | "loading" | "ready" | "unavailable"
  /** 0–100 while downloading. */
  progress?: number
  reason?: string
}

/** A single live-transcript broadcast: one interim/final result. */
export interface LiveTranscript {
  type: "interim" | "final"
  id: string
  utteranceId: string | null
  speaker: string
  text: string
  timestamp: number | null
}

/** Full state snapshot pushed to the UI on every WebView open. */
export interface CaptionsSnapshot {
  settings: CaptionSettings
  transcripts: Transcript[]
  displayPreview: DisplayPreview | null
  cloudStatus: CloudClientStatus
  displayCapabilities: CaptionsDisplayCapabilities
  /** Null until the phone reports it (phones before on-device model status never do). */
  offlineModelStatus: OfflineModelStatus | null
}
