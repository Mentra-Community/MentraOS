import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import type {WakeWordEvent} from "@mentra/bluetooth-sdk"

import {ModelRetry} from "./ModelRetry"
import offlineSpeechModelService from "./OfflineSpeechModelService"
import wakeWordModelManager from "./WakeWordModelManager"
import {type WakeWordEngine, wakeWordEngine, wakeWordKeywordsOverride} from "./wakeWordDevelopment"

const PHRASE = "Hey Mentra"

/**
 * On-device "Hey Mentra" detection. The engine preloads the detector at start-up
 * when its model is on the phone (`preload`), and from then on it stays loaded:
 * a miniapp that subscribes never waits for a model load, and when the last one
 * unsubscribes the model is kept and its detections are dropped. Without a
 * preload it runs on demand: while any miniapp subscribes to
 * `wake_word`, the detector runs with the Speech-page keyword-spotting model
 * (downloaded first if missing). A "Hey Mentra" model that ships with the
 * app confirms each detection (the "verified" engine), unless the
 * `wake_word_classic` developer setting asks for the spotter alone. When no miniapp subscribes it is turned off, which
 * releases the model. Events describe only the wake-word model. Audio and inference never
 * cross into JavaScript.
 */
export class WakeWordService {
  private subscribed = false
  /** Preloaded at start-up: the model stays loaded whether or not a miniapp subscribes. */
  private resident = false
  private generation = 0
  private chain: Promise<void> = Promise.resolve()
  private readonly retry = new ModelRetry()
  private emit?: (event: WakeWordEvent) => void
  private status: WakeWordEvent = {kind: "loading", phrase: PHRASE, timestamp: Date.now()}

  /** The detector's current state, for a miniapp that just subscribed. */
  currentStatus(): WakeWordEvent {
    return {...this.status}
  }

  /**
   * A native wake-word event. Returns the event to forward to subscribers, or
   * null when nobody should see it (detection is off).
   */
  onNativeEvent(event: WakeWordEvent): WakeWordEvent | null {
    if (!this.wanted()) return null
    if (event.kind === "detected") return this.subscribed ? event : null
    this.status = event
    if (event.kind === "error") this.scheduleRetry(this.generation)
    else if (event.kind === "ready") this.retry.reset()
    return this.subscribed ? event : null
  }

  /**
   * Load the detector now and keep it loaded (engine start-up), so no miniapp
   * session waits for it. Only a model already on the phone is loaded: the
   * download still happens when a miniapp first subscribes.
   */
  preload(): void {
    if (this.resident) return
    this.resident = true
    if (this.subscribed) return
    console.log("WAKE_WORD: preloading the detector at start-up; it stays loaded")
    this.enqueue(++this.generation, true)
  }

  setSubscribed(active: boolean, emit: (event: WakeWordEvent) => void): void {
    this.emit = emit
    if (this.subscribed === active) return
    this.subscribed = active
    // Resident: keep the model loaded for the next subscriber, and a subscriber
    // to a loaded detector has nothing to wait for (it gets the current status).
    if (this.resident && (!active || this.status.kind === "ready")) return
    const generation = ++this.generation
    this.retry.reset()
    if (active) this.publish({kind: "loading", phrase: PHRASE, timestamp: Date.now()})
    this.enqueue(generation, active)
  }

  /**
   * Reload the detector: it reads keywords.txt again (the wake_word_keywords developer setting changed) or switches
   * engine (wake_word_classic). Native keeps a loaded model across enables, so release it first; the next start
   * rewrites keywords.txt and loads the engine the settings name.
   */
  reload(reason: string): void {
    if (!this.wanted()) return
    console.log(`WAKE_WORD: ${reason}; reloading the detector`)
    const generation = ++this.generation
    this.retry.reset()
    this.publish({kind: "loading", phrase: PHRASE, timestamp: Date.now()})
    this.enqueue(generation, false)
    this.enqueue(generation, true)
  }

  private enqueue(generation: number, active: boolean): void {
    this.chain = this.chain.catch(() => undefined).then(() => (active ? this.start(generation) : this.stop()))
  }

  private async start(generation: number): Promise<void> {
    const current = () => generation === this.generation && this.wanted()
    if (!current()) return
    const engine = wakeWordEngine()
    if (!(await wakeWordModelManager.isModelAvailable())) {
      // A start-up preload never downloads; the first subscriber does.
      if (!this.subscribed) {
        console.log("WAKE_WORD: no wake-word model on the phone yet; it loads when a miniapp first needs it")
        return
      }
      this.publish({kind: "loading", phrase: PHRASE, timestamp: Date.now(), message: "Downloading the wake-word model"})
      try {
        await offlineSpeechModelService.downloadWakeWordModel((percent) => {
          if (current()) {
            this.publish({
              kind: "loading",
              phrase: PHRASE,
              timestamp: Date.now(),
              message: `Downloading the wake-word model (${percent}%)`,
            })
          }
        })
      } catch (error) {
        if (current()) this.fail(generation, `Could not download the wake-word model: ${errorMessage(error)}`)
        return
      }
    }
    if (!current()) return
    try {
      // Resolves once the model is loaded and native has sent "ready".
      await this.enableClassic(engine, current)
    } catch (error) {
      // A failed load rejects without a native "error" event; report it here.
      if (current()) this.fail(generation, `Could not start wake-word detection: ${errorMessage(error)}`)
    }
  }

  /**
   * Native refuses a keywords.txt that sherpa-onnx would exit the app on. When that text is the wake_word_keywords
   * developer setting, keep the detector working with the built-in keywords instead.
   */
  private async enableClassic(engine: WakeWordEngine, current: () => boolean): Promise<void> {
    const path = wakeWordModelManager.getModelPath()
    try {
      await BluetoothSdk.setWakeWordDetection(true, path, engine)
    } catch (error) {
      if (!current() || !wakeWordKeywordsOverride() || !/Invalid keywords\.txt/.test(errorMessage(error))) throw error
      console.warn(`WAKE_WORD: the wake_word_keywords setting was rejected (${errorMessage(error)}); using the built-in keywords`)
      await wakeWordModelManager.writeBuiltinKeywords()
      if (!current()) return
      await BluetoothSdk.setWakeWordDetection(true, path, engine)
    }
  }

  private async stop(): Promise<void> {
    try {
      await BluetoothSdk.setWakeWordDetection(false, null, null)
    } catch (error) {
      console.warn("WAKE_WORD: teardown failed", error)
    }
  }

  private fail(generation: number, message: string): void {
    this.publish({kind: "error", phrase: PHRASE, timestamp: Date.now(), message})
    this.scheduleRetry(generation)
  }

  /** Retry on the shared model schedule while a miniapp still wants the wake word. */
  private scheduleRetry(generation: number): void {
    const delay = this.retry.schedule(() => {
      if (generation !== this.generation || !this.wanted()) return
      this.enqueue(generation, true)
    })
    console.log(`WAKE_WORD: retrying in ${Math.round(delay / 1000)}s`)
  }

  private wanted(): boolean {
    return this.subscribed || this.resident
  }

  private publish(event: WakeWordEvent): void {
    this.status = event
    if (this.subscribed) this.emit?.(event)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const wakeWordService = new WakeWordService()
