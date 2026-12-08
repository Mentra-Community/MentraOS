// import NetInfo from "@react-native-community/netinfo"

import intentModelManager from "./intent/IntentModelManager"
import {onPreferredLanguageChange, preferredLanguage} from "./preferredLanguage"
import STTModelManager from "./STTModelManager"
import TTSModelManager from "./TTSModelManager"
import WakeWordModelManager from "./WakeWordModelManager"

export type DownloadStage = "idle" | "downloading" | "extracting" | "complete" | "failed"

export interface DownloadStatus {
  kind: "stt" | "tts" | "wakeword" | "intent"
  languageCode: string
  stage: DownloadStage
  /** 0–100, only meaningful while stage is "downloading" or "extracting". */
  percent: number
}

type StatusListener = (status: DownloadStatus | null) => void

/**
 * The Speech-page download system. Every speech model download goes through
 * here (the startup background download, a miniapp that needs a missing model,
 * a tap on the Speech page), so progress always shows on the Speech page.
 */
class OfflineSpeechModelService {
  private static instance: OfflineSpeechModelService
  private started = false
  private sttPromise: Promise<void> | null = null
  private ttsPromise: Promise<void> | null = null

  private currentStatus: DownloadStatus | null = null
  private listeners = new Set<StatusListener>()

  private constructor() {}

  static getInstance(): OfflineSpeechModelService {
    if (!OfflineSpeechModelService.instance) {
      OfflineSpeechModelService.instance = new OfflineSpeechModelService()
    }
    return OfflineSpeechModelService.instance
  }

  startBackgroundDownloads(): void {
    if (this.started) return
    this.started = true
    this.followPreferredLanguage()

    // Wi-Fi gate (currently disabled — uncomment to skip background downloads on cellular):
    // NetInfo.fetch().then((state) => {
    //   if (state.type !== "wifi") {
    //     console.log("OFFLINE_MODELS: skipping background download — not on Wi-Fi")
    //     return
    //   }
    //   void this.ensureDefaultModels().catch((error) => {
    //     console.warn("OFFLINE_MODELS: background model setup failed:", error)
    //   })
    // })

    void this.ensureDefaultModels().catch((error) => {
      console.warn("OFFLINE_MODELS: background model setup failed:", error)
    })
  }

  /**
   * Subscribe to download status changes; fires immediately with the current
   * status. Each event names its model (`kind` + `languageCode`); downloads of
   * different models can interleave.
   */
  subscribe(listener: StatusListener): () => void {
    this.listeners.add(listener)
    listener(this.currentStatus)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getStatus(): DownloadStatus | null {
    return this.currentStatus
  }

  private setStatus(status: DownloadStatus | null): void {
    this.currentStatus = status
    for (const listener of this.listeners) {
      try {
        listener(status)
      } catch (e) {
        console.warn("OFFLINE_MODELS: status listener threw:", e)
      }
    }
  }

  async ensureDefaultModels(): Promise<void> {
    // Sequence STT, TTS, the wake word, then the intent model so the Speech page shows one
    // coherent progress at a time. STT first because it's the primary use case.
    try {
      await this.ensureSttModel()
    } catch (error) {
      console.warn("OFFLINE_MODELS: STT model setup failed:", error)
    }
    try {
      await this.ensureTtsModel()
    } catch (error) {
      console.warn("OFFLINE_MODELS: TTS model setup failed:", error)
    }
    try {
      await this.downloadWakeWordModel()
    } catch (error) {
      console.warn("OFFLINE_MODELS: wake-word model setup failed:", error)
    }
    try {
      await this.downloadIntentModel()
    } catch (error) {
      console.warn("OFFLINE_MODELS: intent model setup failed:", error)
    }
  }

  /**
   * Make the on-device recognizer run the model for the person's language, downloading it if needed. A call
   * during a running one runs it again afterwards, so a language change mid-download still lands.
   */
  async ensureSttModel(): Promise<void> {
    this.sttAgain = true
    if (this.sttPromise) return this.sttPromise
    this.sttPromise = this.repeat("stt", () => this.ensureSttModelInner()).finally(() => {
      this.sttPromise = null
    })
    return this.sttPromise
  }

  /** Make the on-device voice speak the person's language, downloading it if needed. */
  async ensureTtsModel(): Promise<void> {
    this.ttsAgain = true
    if (this.ttsPromise) return this.ttsPromise
    this.ttsPromise = this.repeat("tts", () => this.ensureTtsModelInner()).finally(() => {
      this.ttsPromise = null
    })
    return this.ttsPromise
  }

  private sttAgain = false
  private ttsAgain = false

  private async repeat(kind: "stt" | "tts", run: () => Promise<void>): Promise<void> {
    const again = () => (kind === "stt" ? this.sttAgain : this.ttsAgain)
    while (again()) {
      if (kind === "stt") this.sttAgain = false
      else this.ttsAgain = false
      await run()
    }
    // The model in use may have changed with no download (one already on the phone): say so, so the Speech page shows it.
    const current = kind === "stt" ? STTModelManager.getCurrentLanguage() : TTSModelManager.getCurrentLanguage()
    this.setStatus({kind, languageCode: current, stage: "complete", percent: 100})
  }

  /** Move the on-device models to the person's language whenever it changes. */
  private followPreferredLanguage(): void {
    onPreferredLanguageChange(() => {
      void this.ensureSttModel().catch((error) => console.warn("OFFLINE_MODELS: STT model setup failed:", error))
      void this.ensureTtsModel().catch((error) => console.warn("OFFLINE_MODELS: TTS model setup failed:", error))
    })
  }

  /** The listed STT model for the person's language; none (for example Ukrainian) keeps the saved one. */
  private wantedSttCode(saved: string): string {
    return (
      STTModelManager.findModelForLanguage(preferredLanguage())?.code ?? (saved || STTModelManager.getCurrentLanguage())
    )
  }

  /** The on-device voice's language for the person's language; one it can't speak keeps the saved one. */
  private wantedTtsCode(saved: string): string {
    const primary = preferredLanguage().split("-")[0]
    return TTSModelManager.getAvailableLanguages().some((language) => language.code === primary)
      ? primary
      : saved || TTSModelManager.getCurrentLanguage()
  }

  /**
   * Download an STT model with its progress on the Speech page. Joins a
   * download of the same model that is already running. Never changes the
   * selected model.
   */
  async downloadSttModel(code: string, onProgress?: (percent: number) => void): Promise<void> {
    if (await STTModelManager.isModelAvailable(code)) return
    await this.track("stt", code, onProgress, (progress, extraction) =>
      STTModelManager.downloadModel(code, progress, extraction),
    )
  }

  /** Download the wake-word model with its progress on the Speech page. */
  async downloadWakeWordModel(onProgress?: (percent: number) => void): Promise<void> {
    if (await WakeWordModelManager.isModelAvailable()) return
    await this.track("wakeword", WakeWordModelManager.code, onProgress, (progress, extraction) =>
      WakeWordModelManager.downloadModel(progress, extraction),
    )
  }

  /** Download the intent model (miniapp `transcription.onIntent`) with its progress on the Speech page. */
  async downloadIntentModel(): Promise<void> {
    if (await intentModelManager.isModelAvailable()) return
    await this.track("intent", intentModelManager.code, undefined, (progress) =>
      intentModelManager.downloadModel(progress),
    )
  }

  private async track(
    kind: DownloadStatus["kind"],
    code: string,
    onProgress: ((percent: number) => void) | undefined,
    download: (
      onProgress: (progress: {percentage: number}) => void,
      onExtraction: (progress: {percentage: number}) => void,
    ) => Promise<void>,
  ): Promise<void> {
    console.log(`OFFLINE_MODELS: downloading ${kind} model: ${code}`)
    this.setStatus({kind, languageCode: code, stage: "downloading", percent: 0})
    try {
      await download(
        (p) => {
          this.setStatus({kind, languageCode: code, stage: "downloading", percent: p.percentage})
          onProgress?.(p.percentage)
        },
        (p) => this.setStatus({kind, languageCode: code, stage: "extracting", percent: p.percentage}),
      )
      this.setStatus({kind, languageCode: code, stage: "complete", percent: 100})
      console.log(`OFFLINE_MODELS: ${kind} model downloaded: ${code}`)
    } catch (error) {
      this.setStatus({kind, languageCode: code, stage: "failed", percent: 0})
      throw error
    }
  }

  private async ensureSttModelInner(): Promise<void> {
    const saved = await STTModelManager.getCurrentLanguageFromPreferences()
    const replacement = saved ? STTModelManager.getLegacyReplacement(saved) : undefined
    const code = this.wantedSttCode(replacement ?? saved)
    if (replacement && code === replacement) {
      await this.replaceLegacySttModel(saved, replacement)
      return
    }

    if (await STTModelManager.isModelAvailable(code)) {
      await STTModelManager.activateLanguage(code)
      console.log(`OFFLINE_MODELS: STT model ready: ${code}`)
    } else {
      await this.downloadSttModel(code)
      // The person's language can change while this downloads; the next pass takes the new one.
      if (this.wantedSttCode(replacement ?? saved) === code) await STTModelManager.activateLanguage(code)
    }
    // A legacy model the person's language replaced with another one is freed once that one runs.
    if (replacement && STTModelManager.getCurrentLanguage() !== saved) await STTModelManager.deleteModel(saved)
  }

  /**
   * A saved model that is no longer listed (the old English Zipformer) keeps
   * running while its replacement downloads; then the replacement becomes the
   * saved model and the old folder is deleted. A failed download leaves the old
   * model in place and runs again next launch. Used only when the person's
   * language has no other model; one that has gets that model instead.
   */
  private async replaceLegacySttModel(legacy: string, replacement: string): Promise<void> {
    console.log(`OFFLINE_MODELS: replacing saved STT model ${legacy} with ${replacement}`)
    await this.downloadSttModel(replacement)
    if (STTModelManager.getCurrentLanguage() === legacy) await STTModelManager.activateLanguage(replacement)
    await STTModelManager.deleteModel(legacy)
    console.log(`OFFLINE_MODELS: STT model ${legacy} replaced by ${replacement}`)
  }

  private async ensureTtsModelInner(): Promise<void> {
    const saved = await TTSModelManager.getCurrentLanguageFromPreferences()
    const code = this.wantedTtsCode(saved)

    if (await TTSModelManager.isModelAvailable(code)) {
      await TTSModelManager.activateLanguage(code)
      console.log(`OFFLINE_MODELS: TTS model ready: ${code}`)
      return
    }

    await this.track("tts", code, undefined, (progress, extraction) =>
      TTSModelManager.downloadModel(code, progress, extraction),
    )
    await TTSModelManager.activateLanguage(code)
  }
}

const offlineSpeechModelService = OfflineSpeechModelService.getInstance()
export {OfflineSpeechModelService}
export default offlineSpeechModelService
