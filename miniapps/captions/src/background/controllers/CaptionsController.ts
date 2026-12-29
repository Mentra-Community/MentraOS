/**
 * CaptionsController — the always-on captions logic for this local miniapp.
 *
 * Lives inside the per-miniapp JSContext (NOT the WebView). It is a faithful
 * port of the cloud app's four session managers, fused into one controller:
 *
 *   UserSession        -> start() lifecycle + transcription subscription
 *   SettingsManager    -> storage-backed settings (load on start, persist on change)
 *   TranscriptsManager -> transcript list bookkeeping + UI broadcast
 *   DisplayManager     -> CaptionsFormatter-driven glasses rendering + configurable inactivity clear
 *
 * Transport seam swaps vs. the cloud app:
 *   appSession.events.onTranscriptionForLanguage(locale, h, {hints})
 *        -> session.transcription.forLanguage(locale, h)
 *           + session.transcription.configure({languageHints})
 *           + session.transcription.on(h) for "auto"
 *   appSession.layouts.showTextWall(text, {view, durationMs})
 *        -> session.display.render([full-canvas text element]) — the scene API;
 *           a stable element id updates in place, render([]) clears
 *   appSession.simpleStorage.get/set
 *        -> session.storage.get/set (JSON-encode yourself)
 *   SSE broadcast(type, payload)
 *        -> session.ui.send(channel, payload)
 *
 * The on-device TranscriptionData has no utteranceId/speakerId (only text /
 * isFinal / language), so the legacy interim->final path is taken and every
 * utterance is attributed to "Speaker 1". The diarization-aware branches from
 * the cloud app are preserved verbatim for forward-compat but won't fire here.
 *
 * Subscriptions are bound to the session lifetime, not any React component.
 * Closing the WebView does NOT stop transcription — the controller survives
 * open/close cycles because the JSContext does, and re-hydrates the UI with a
 * full snapshot on every session.ui.onOpen.
 */

import type {
  CloudClientStatus,
  LanguageHint,
  MiniappSession,
  TranscriptionData,
  TranscriptionLanguage,
  UnsubscribeFn,
} from "@mentra/miniapp/background"

import {CaptionsFormatter} from "../../core/CaptionsFormatter"
import {convertToPinyin} from "../../core/ChineseUtils"
import type {Channels} from "../../shared/channels"
import {UI_PAGES} from "../../shared/uiPages"
import {createNavigator} from "../uiNavigate"
import {
  CAPTION_TIMEOUT_OPTIONS_SECONDS,
  DEFAULT_CAPTION_TIMEOUT_SECONDS,
  type CaptionPosition,
  type CaptionSettings,
  type CaptionsDisplayCapabilities,
  type CaptionsSnapshot,
  type DisplayPreview,
  type OfflineModelStatus,
  type Transcript,
} from "../../shared/types"

type Send = <C extends keyof Channels & string>(channel: C, payload: Channels[C]) => void
type On = <C extends keyof Channels & string>(channel: C, cb: (payload: Channels[C]) => void) => () => void

interface TranscriptEntry {
  id: string
  utteranceId: string | null
  speaker: string
  text: string
  timestamp: number | null
  isFinal: boolean
  receivedAt: number
}

// ── Settings defaults (mirror SettingsManager) ─────────────────────────────
const DEFAULT_SETTINGS: CaptionSettings = {
  language: "auto",
  languageHints: [],
  useOfflineStt: false,
  displayLines: 3,
  displayWidth: 1, // 0=Narrow, 1=Medium, 2=Wide
  captionPosition: "top",
  wordBreaking: false,
  captionTimeoutSeconds: DEFAULT_CAPTION_TIMEOUT_SECONDS,
}

const STORAGE_KEYS = {
  language: "language",
  languageHints: "languageHints",
  useOfflineStt: "useOfflineStt",
  displayLines: "displayLines",
  displayWidth: "displayWidth",
  captionPosition: "captionPosition",
  wordBreaking: "wordBreaking",
  captionTimeoutSeconds: "captionTimeoutSeconds",
} as const
const TRANSCRIPT_TIMING_TELEMETRY = (globalThis as {__DEV__?: boolean}).__DEV__ === true

export class CaptionsController {
  private subscribed = false
  private readonly unsubs: Array<() => void> = []

  private transcriptionCleanup: UnsubscribeFn | null = null
  private inactivityTimer: ReturnType<typeof setTimeout> | null = null

  // session.ui, retyped against this miniapp's channel registry. The SDK types
  // `session.ui` as UIModule<default-channels>; cast through unknown to bind it
  // to our Channels (mirrors the example-miniapp's approach).
  private ui!: {
    send: Send
    on: On
    onOpen: (cb: () => void) => () => void
    handle: (channel: "ui:take-navigate", fn: () => {route: string} | null) => void
  }

  private readonly nav = createNavigator({
    pages: UI_PAGES,
    ui: {isOpen: () => this.session.ui.isOpen()},
    send: (route) => this.ui.send("ui:navigate", {route}),
  })

  // ── Settings state (SettingsManager) ─────────────────────────────────────
  private settings: CaptionSettings = {...DEFAULT_SETTINGS}

  // ── Transcript list state (TranscriptsManager) ───────────────────────────
  private transcripts: TranscriptEntry[] = []
  private readonly maxTranscripts = 100

  // ── Display state (DisplayManager) ───────────────────────────────────────
  private formatter = new CaptionsFormatter()
  private renderRevision = 0
  private currentIsFinal = true
  private lastSpeakerId: string | undefined = undefined
  private lastDisplayPreview: DisplayPreview | null = null
  private currentDisplayText = ""
  private activeInterim: {text: string; speakerId?: string; speakerChanged: boolean} | null = null
  private cloudStatus: CloudClientStatus = {status: "disconnected", audioTransport: "none"}
  private offlineModelStatus: OfflineModelStatus | null = null

  constructor(private readonly session: MiniappSession) {}

  /** Idempotent — safe to call multiple times. */
  async start(): Promise<void> {
    if (this.subscribed) return
    this.subscribed = true

    this.ui = this.session.ui as unknown as {
      send: Send
      on: On
      onOpen: (cb: () => void) => () => void
      handle: (channel: "ui:take-navigate", fn: () => {route: string} | null) => void
    }
    // `ui_navigate` shows one of its pages (shared/uiPages.ts): "captions settings". Registered first, so a call
    // that comes with the app's launch is answered; a screen still loading takes the route once.
    try {
      this.unsubs.push(this.session.actions.handle("ui_navigate", (params) => this.nav.navigate(params)))
      this.ui.handle("ui:take-navigate", () => this.nav.take())
    } catch (err) {
      console.log("LocalCaptions: failed to register ui_navigate", err)
    }

    this.unsubs.push(
      this.session.onCapabilitiesChange(() => {
        this.refreshDisplay()
        this.broadcastDisplayCapabilities()
      }),
    )
    await this.session.waitForReady()

    // Load persisted settings, then subscribe to transcription accordingly.
    await this.loadSettings()
    this.applySettingsToDisplay()
    this.subscribeTranscription()
    this.subscribeCloudStatus()
    this.subscribeOfflineModelStatus()

    this.registerUiHandlers()
    console.log(`LocalCaptions: started (lang=${this.settings.language})`)
  }

  stop(): void {
    this.renderRevision++
    if (this.transcriptionCleanup) {
      try {
        this.transcriptionCleanup()
      } catch {
        /* ignore */
      }
      this.transcriptionCleanup = null
    }
    if (this.inactivityTimer) {
      clearTimeout(this.inactivityTimer)
      this.inactivityTimer = null
    }
    for (const u of this.unsubs) {
      try {
        u()
      } catch {
        /* ignore */
      }
    }
    this.unsubs.length = 0
    this.subscribed = false
  }

  // ───────────────────────────────────────────────────────────────────────
  // UI bus
  // ───────────────────────────────────────────────────────────────────────

  private registerUiHandlers(): void {
    // Full snapshot on every WebView open (replaces SSE initial /api/transcripts
    // + /api/settings hydration).
    this.unsubs.push(
      this.ui.onOpen(() => {
        this.sendSnapshot()
      }),
    )

    this.unsubs.push(
      this.ui.on("captions:request-snapshot", () => {
        this.sendSnapshot()
      }),
    )

    // UI → background settings writes (replace the REST POST endpoints).
    this.unsubs.push(
      this.ui.on("captions:set-language", ({language}) => {
        void this.setLanguage(language)
      }),
    )
    this.unsubs.push(
      this.ui.on("captions:set-language-hints", ({hints}) => {
        void this.setLanguageHints(hints)
      }),
    )
    this.unsubs.push(
      this.ui.on("captions:set-use-offline-stt", ({enabled}) => {
        void this.setUseOfflineStt(enabled)
      }),
    )
    this.unsubs.push(
      this.ui.on("captions:set-display-lines", ({lines}) => {
        void this.setDisplayLines(lines)
      }),
    )
    this.unsubs.push(
      this.ui.on("captions:set-display-width", ({width}) => {
        void this.setDisplayWidth(width)
      }),
    )
    this.unsubs.push(
      this.ui.on("captions:set-caption-position", ({position}) => {
        void this.setCaptionPosition(position)
      }),
    )
    this.unsubs.push(
      this.ui.on("captions:set-word-breaking", ({enabled}) => {
        void this.setWordBreaking(enabled)
      }),
    )
    this.unsubs.push(
      this.ui.on("captions:set-caption-timeout", ({seconds}) => {
        void this.setCaptionTimeoutSeconds(seconds)
      }),
    )
    this.unsubs.push(
      this.ui.on("captions:clear", () => {
        this.clearTranscripts()
      }),
    )
  }

  private sendSnapshot(): void {
    const snapshot: CaptionsSnapshot = {
      settings: {...this.settings},
      transcripts: this.publicTranscripts(),
      displayPreview: this.lastDisplayPreview,
      cloudStatus: {...this.cloudStatus},
      displayCapabilities: this.getDisplayCapabilities(),
      offlineModelStatus: this.offlineModelStatus ? {...this.offlineModelStatus} : null,
    }
    this.ui.send("captions:snapshot", snapshot)
  }

  // ───────────────────────────────────────────────────────────────────────
  // Settings (SettingsManager port)
  // ───────────────────────────────────────────────────────────────────────

  private async loadSettings(): Promise<void> {
    try {
      const [language, hintsRaw, useOfflineSttRaw, linesRaw, widthRaw, positionRaw, wbRaw, timeoutRaw] =
        await Promise.all([
          this.session.storage.get(STORAGE_KEYS.language),
          this.session.storage.get(STORAGE_KEYS.languageHints),
          this.session.storage.get(STORAGE_KEYS.useOfflineStt),
          this.session.storage.get(STORAGE_KEYS.displayLines),
          this.session.storage.get(STORAGE_KEYS.displayWidth),
          this.session.storage.get(STORAGE_KEYS.captionPosition),
          this.session.storage.get(STORAGE_KEYS.wordBreaking),
          this.session.storage.get(STORAGE_KEYS.captionTimeoutSeconds),
        ])

      this.settings.language = language || "auto"

      this.settings.languageHints = (() => {
        if (!hintsRaw) return []
        try {
          const parsed = JSON.parse(hintsRaw)
          return Array.isArray(parsed) ? parsed : []
        } catch {
          return []
        }
      })()

      this.settings.useOfflineStt =
        useOfflineSttRaw == null ? DEFAULT_SETTINGS.useOfflineStt : useOfflineSttRaw === "true"

      this.settings.displayLines = (() => {
        if (!linesRaw) return 3
        const p = parseInt(linesRaw, 10)
        return isNaN(p) ? 3 : p
      })()

      this.settings.displayWidth = (() => {
        if (!widthRaw) return 1
        const p = parseInt(widthRaw, 10)
        if (isNaN(p) || p < 0 || p > 2) return 1
        return p
      })()

      this.settings.captionPosition = positionRaw === "bottom" ? "bottom" : "top"

      this.settings.wordBreaking = wbRaw == null ? DEFAULT_SETTINGS.wordBreaking : wbRaw === "true"

      this.settings.captionTimeoutSeconds = (() => {
        if (!timeoutRaw) return DEFAULT_CAPTION_TIMEOUT_SECONDS
        const parsed = parseInt(timeoutRaw, 10)
        return isSupportedCaptionTimeoutSeconds(parsed) ? parsed : DEFAULT_CAPTION_TIMEOUT_SECONDS
      })()
    } catch (err) {
      console.log("LocalCaptions: failed to load settings, using defaults", err)
      this.settings = {...DEFAULT_SETTINGS}
    }
  }

  private async setLanguage(language: string): Promise<void> {
    this.settings.language = language
    await this.persist(STORAGE_KEYS.language, language)
    // Re-subscribe transcription with the new language + hints.
    this.subscribeTranscription()
    this.broadcastSettings()
  }

  private async setLanguageHints(hints: string[]): Promise<void> {
    this.settings.languageHints = hints
    await this.persist(STORAGE_KEYS.languageHints, JSON.stringify(hints))
    this.subscribeTranscription()
    this.broadcastSettings()
  }

  private async setUseOfflineStt(enabled: boolean): Promise<void> {
    this.settings.useOfflineStt = enabled
    await this.persist(STORAGE_KEYS.useOfflineStt, enabled.toString())
    this.subscribeTranscription()
    this.broadcastSettings()
  }

  private async setDisplayLines(lines: number): Promise<void> {
    if (lines < 2 || lines > 5) return
    this.settings.displayLines = lines
    await this.persist(STORAGE_KEYS.displayLines, lines.toString())
    this.applySettingsToDisplay()
    this.broadcastSettings()
  }

  private async setDisplayWidth(width: number): Promise<void> {
    if (width < 0 || width > 2) return
    this.settings.displayWidth = width
    await this.persist(STORAGE_KEYS.displayWidth, width.toString())
    this.applySettingsToDisplay()
    this.broadcastSettings()
  }

  private async setCaptionPosition(position: CaptionPosition): Promise<void> {
    if (position !== "top" && position !== "bottom") return
    this.settings.captionPosition = position
    await this.persist(STORAGE_KEYS.captionPosition, position)
    // Position changes must preserve an active interim transcript. Rebuilding
    // from formatter history here would include finals only and could leave the
    // interim in its old box (or replace it with stale finalized text).
    if (this.currentDisplayText.trim()) {
      this.showTextWall(this.currentDisplayText)
    }
    this.broadcastSettings()
  }

  private async setWordBreaking(enabled: boolean): Promise<void> {
    this.settings.wordBreaking = enabled
    await this.persist(STORAGE_KEYS.wordBreaking, enabled.toString())
    this.applySettingsToDisplay()
    this.broadcastSettings()
  }

  private async setCaptionTimeoutSeconds(seconds: number): Promise<void> {
    if (!isSupportedCaptionTimeoutSeconds(seconds)) return
    this.settings.captionTimeoutSeconds = seconds
    await this.persist(STORAGE_KEYS.captionTimeoutSeconds, seconds.toString())
    if (this.inactivityTimer !== null) {
      this.resetInactivityTimer()
    }
    this.broadcastSettings()
  }

  private async persist(key: string, value: string): Promise<void> {
    try {
      await this.session.storage.set(key, value)
    } catch (err) {
      console.log(`LocalCaptions: failed to persist ${key}`, err)
    }
  }

  private broadcastSettings(): void {
    this.ui.send("captions:settings-update", {...this.settings})
  }

  private getDisplayCapabilities(): CaptionsDisplayCapabilities {
    return {
      canPosition: this.session.capabilities?.display?.canPosition === true,
    }
  }

  private broadcastDisplayCapabilities(): void {
    this.ui.send("captions:display-capabilities", this.getDisplayCapabilities())
  }

  // ───────────────────────────────────────────────────────────────────────
  // Transcription subscription (UserSession.initialize port)
  // ───────────────────────────────────────────────────────────────────────

  private subscribeTranscription(): void {
    // Tear down any existing subscription before re-subscribing.
    if (this.transcriptionCleanup) {
      try {
        this.transcriptionCleanup()
      } catch {
        /* ignore */
      }
      this.transcriptionCleanup = null
    }

    const language = this.settings.language
    const hints = this.settings.languageHints
    const options = this.settings.useOfflineStt ? {processing: "localOnly" as const} : {}

    try {
      if (hints.length > 0) {
        // configure() is a request now (issue 021): the promise rejects if the
        // runtime can't apply the hints. Log loudly; hints failing must not
        // take the caption stream down with them.
        this.session.transcription
          .configure({languageHints: hints as LanguageHint[]})
          .catch((err) => console.error("LocalCaptions: language hints not applied", err))
      }

      const handler = (data: TranscriptionData) => {
        void this.handleTranscription(data)
      }

      if (language === "auto") {
        // Auto detect: name no language, so whatever language is spoken is captioned.
        this.transcriptionCleanup = this.session.transcription.on(handler, options)
      } else {
        // The SDK owns language validation now: bare registry codes from the
        // UI ("fr") canonicalize to their BCP-47 tag ("fr-FR"); invalid values
        // throw MiniappValidationError (caught below). The old local
        // name->locale mapping table is gone — its silent en-US default is
        // exactly what broke language selection (OS-1746).
        this.transcriptionCleanup = this.session.transcription.forLanguage(
          language as TranscriptionLanguage,
          handler,
          options,
        )
      }
    } catch (err) {
      // Fall back to AUTO, not en-US: auto still captions whatever is spoken,
      // while a silent en-US fallback reintroduces the wrong-language bug.
      console.error("LocalCaptions: transcription subscribe failed, falling back to auto", err)
      this.transcriptionCleanup = this.session.transcription.on((data) => {
        void this.handleTranscription(data)
      }, options)
    }
  }

  private subscribeCloudStatus(): void {
    try {
      this.unsubs.push(
        this.session.cloud.onStatusChanged((status) => {
          this.cloudStatus = {...status}
          this.ui.send("captions:cloud-status", {...this.cloudStatus})
        }),
      )
    } catch (err) {
      console.log("LocalCaptions: cloud status subscribe failed", err)
    }
  }

  /**
   * Follows the phone's on-device speech model, so offline captions can say
   * why no text arrives (say, no on-device model for the caption language)
   * instead of staying blank.
   */
  private subscribeOfflineModelStatus(): void {
    try {
      this.unsubs.push(
        this.session.transcription.onModelStatus((status) => {
          const previous = this.offlineModelStatus
          this.offlineModelStatus = {...status}
          if (this.settings.useOfflineStt && status.state === "unavailable" && previous?.reason !== status.reason) {
            console.log(`LocalCaptions: offline captions unavailable: ${status.reason ?? "unknown reason"}`)
          }
          this.ui.send("captions:offline-model-status", {...status})
        }),
      )
    } catch (err) {
      console.log("LocalCaptions: offline model status subscribe failed", err)
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // Transcription handling (TranscriptsManager port)
  // ───────────────────────────────────────────────────────────────────────

  private async handleTranscription(data: TranscriptionData): Promise<void> {
    const controllerReceivedAt = Date.now()
    const hostReceivedAt = (data as {__hostReceivedAt?: number}).__hostReceivedAt
    if (TRANSCRIPT_TIMING_TELEMETRY) {
      console.log(
        `LocalCaptions: transcript bg_recv t=${controllerReceivedAt} final=${data.isFinal} hostDelta=${
          hostReceivedAt ? controllerReceivedAt - hostReceivedAt : -1
        }ms text="${data.text.slice(0, 48)}"`,
      )
    }
    // On-device TranscriptionData has only {text, isFinal, language?}. There is
    // no utteranceId/speakerId, so we take the legacy interim/final path and
    // attribute every utterance to Speaker 1.
    const utteranceId: string | null = (data as {utteranceId?: string}).utteranceId ?? null
    const speakerId: string | undefined = (data as {speakerId?: string}).speakerId

    const entry = this.createEntry(data, utteranceId, speakerId)

    if (utteranceId) {
      this.updateByUtteranceId(entry)
    } else {
      if (data.isFinal) {
        this.legacyReplaceInterim(entry)
      } else {
        this.legacyUpdateInterim(entry)
      }
    }

    // 2. Broadcast this transcript frame to the UI.
    if (TRANSCRIPT_TIMING_TELEMETRY) {
      const now = Date.now()
      console.log(
        `LocalCaptions: transcript ui_send t=${now} final=${entry.isFinal} bgDelta=${
          now - controllerReceivedAt
        }ms text="${entry.text.slice(0, 48)}"`,
      )
    }
    this.ui.send("captions:live-transcript", {
      type: entry.isFinal ? "final" : "interim",
      id: entry.id,
      utteranceId: entry.utteranceId,
      speaker: entry.speaker,
      text: entry.text,
      timestamp: entry.timestamp,
    })

    // 3. Process text for the glasses display (pinyin conversion if configured).
    let displayText = data.text
    if (this.settings.language === "Chinese (Pinyin)") {
      displayText = convertToPinyin(displayText)
    }

    // 4. Render on glasses.
    this.processAndDisplay(displayText, data.isFinal, speakerId)
  }

  private createEntry(
    data: TranscriptionData,
    utteranceId: string | null,
    speakerId: string | undefined,
  ): TranscriptEntry {
    const id = utteranceId || this.randomId()
    return {
      id,
      utteranceId,
      speaker: this.formatSpeakerId(speakerId),
      text: data.text,
      timestamp: data.isFinal ? Date.now() : null,
      isFinal: data.isFinal,
      receivedAt: Date.now(),
    }
  }

  private formatSpeakerId(speakerId: string | undefined): string {
    if (!speakerId) return "Speaker 1"
    return `Speaker ${speakerId}`
  }

  private updateByUtteranceId(entry: TranscriptEntry): void {
    const existingIndex = this.transcripts.findIndex((t) => t.utteranceId === entry.utteranceId)
    if (existingIndex >= 0) {
      this.transcripts[existingIndex] = entry
    } else {
      this.transcripts.push(entry)
    }
    if (this.transcripts.length > this.maxTranscripts) {
      const finals = this.transcripts.filter((t) => t.isFinal)
      const interims = this.transcripts.filter((t) => !t.isFinal)
      const maxFinals = this.maxTranscripts - interims.length
      const trimmedFinals = finals.slice(-maxFinals)
      this.transcripts = [...trimmedFinals, ...interims]
    }
  }

  private legacyUpdateInterim(entry: TranscriptEntry): void {
    this.transcripts = this.transcripts.filter((t) => t.isFinal)
    this.transcripts.push(entry)
  }

  private legacyReplaceInterim(entry: TranscriptEntry): void {
    this.transcripts = this.transcripts.filter((t) => t.isFinal)
    this.transcripts.push(entry)
    if (this.transcripts.length > this.maxTranscripts) {
      this.transcripts = this.transcripts.slice(-this.maxTranscripts)
    }
  }

  private clearTranscripts(): void {
    this.transcripts = []
    this.ui.send("captions:transcripts-update", {transcripts: []})
  }

  private publicTranscripts(): Transcript[] {
    return this.transcripts.map((t) => ({
      id: t.id,
      utteranceId: t.utteranceId,
      speaker: t.speaker,
      text: t.text,
      timestamp: t.timestamp,
      isFinal: t.isFinal,
    }))
  }

  private randomId(): string {
    // crypto.randomUUID may not exist in the JSContext; fall back to a cheap id.
    try {
      const c = (globalThis as {crypto?: {randomUUID?: () => string}}).crypto
      if (c && typeof c.randomUUID === "function") return c.randomUUID()
    } catch {
      /* ignore */
    }
    return `tx-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  }

  // ───────────────────────────────────────────────────────────────────────
  // Display (DisplayManager port)
  // ───────────────────────────────────────────────────────────────────────

  private applySettingsToDisplay(): void {
    this.refreshDisplay()
  }

  private refreshDisplay(): void {
    // Interim text is not part of formatter final-history. Reprocess its raw
    // frame after capability/settings changes so new width/line limits
    // take effect without replacing it with stale finalized text.
    if (this.activeInterim) {
      const result = this.formatter.processTranscription(
        this.activeInterim.text,
        false,
        this.activeInterim.speakerId,
        this.activeInterim.speakerChanged,
      )
      const cleaned = this.cleanTranscriptText(result.displayText)
      this.showTextWall(cleaned)
      return
    }

    const history = this.formatter.getFinalTranscriptHistory()
    if (history.length === 0) {
      this.broadcastDisplayPreview("", [""], true)
      return
    }
    const result = this.formatter.processTranscription("", true, undefined, false)
    if (result.displayText.trim()) {
      const cleaned = this.cleanTranscriptText(result.displayText)
      this.showTextWall(cleaned)
    }
  }

  private processAndDisplay(text: string, isFinal: boolean, speakerId?: string): void {
    const speakerChanged = speakerId !== undefined && speakerId !== this.lastSpeakerId
    if (speakerChanged) {
      this.lastSpeakerId = speakerId
    }
    this.activeInterim = isFinal ? null : {text, speakerId, speakerChanged}
    const result = this.formatter.processTranscription(text, isFinal, speakerId, speakerChanged)
    this.showOnGlasses(result.displayText, isFinal)
    this.resetInactivityTimer()
  }

  private showOnGlasses(text: string, isFinal: boolean): void {
    this.currentIsFinal = isFinal
    const cleaned = this.cleanTranscriptText(text)
    this.showTextWall(cleaned)
  }

  private showTextWall(text: string): void {
    this.currentDisplayText = text
    const revision = ++this.renderRevision
    const d = this.session.capabilities?.display
    const widthFraction = [0.7, 0.85, 1][this.settings.displayWidth] ?? 1
    const isFinal = this.currentIsFinal
    void this.session.display
      .render(
        [
          {
            type: "text",
            id: "caption",
            box: {
              x: 0,
              y: 0,
              w: Math.round((d?.width ?? d?.resolution?.width ?? 576) * widthFraction),
              h: d?.height ?? d?.resolution?.height ?? 288,
            },
            text,
            style: {
              maxLines: this.settings.displayLines,
              textWindow: "end",
              breakMode: this.settings.wordBreaking ? "character" : "word",
              verticalAlign: this.settings.captionPosition,
            },
          },
        ],
        {includeTextLayout: true},
      )
      .then((result) => {
        if (revision !== this.renderRevision) return
        const lines = result.textLayout?.caption?.lines.map((line) => line.text)
        if (lines) this.broadcastDisplayPreview(lines.join("\n"), lines, isFinal)
      })
  }

  private cleanTranscriptText(text: string): string {
    // Strip leading punctuation (Western + Chinese), preserving [N]: speaker labels.
    return text
      .split("\n")
      .map((line) => {
        const speakerLabelMatch = line.match(/^\[\d+\]:\s*/)
        if (speakerLabelMatch) {
          const label = speakerLabelMatch[0]
          const rest = line.substring(label.length)
          return label + rest.replace(/^[.,;:!?。，；：！？]+/, "").trim()
        }
        return line.replace(/^[.,;:!?。，；：！？]+/, "").trim()
      })
      .join("\n")
  }

  private resetInactivityTimer(): void {
    if (this.inactivityTimer) {
      clearTimeout(this.inactivityTimer)
    }
    // Clear the formatter + glasses display after the configured period of inactivity.
    this.inactivityTimer = setTimeout(() => {
      this.inactivityTimer = null
      this.renderRevision++
      this.currentDisplayText = ""
      this.formatter.clear()
      this.lastSpeakerId = undefined
      this.activeInterim = null
      void this.session.display.render([])
    }, this.settings.captionTimeoutSeconds * 1000)
  }

  private broadcastDisplayPreview(text: string, lines: string[], isFinal: boolean): void {
    const preview: DisplayPreview = {text, lines, isFinal, timestamp: Date.now()}
    this.lastDisplayPreview = preview
    this.ui.send("captions:display-preview", preview)
  }
}

export function isSupportedCaptionTimeoutSeconds(seconds: number): boolean {
  return CAPTION_TIMEOUT_OPTIONS_SECONDS.some((option) => option === seconds)
}
