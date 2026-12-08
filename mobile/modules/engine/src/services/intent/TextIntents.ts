import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import * as RNFS from "@dr.pogodin/react-native-fs"

import offlineSpeechModelService from "../OfflineSpeechModelService"
import intentModelManager from "./IntentModelManager"
import {IntentHead, type Embedding} from "./intentHead"
import {INTENT_MODEL} from "./intentModel"
import {embeddingOf} from "./textEmbedding"
import {readTokenizerJson, UnigramTokenizer} from "./unigramTokenizer"

export interface IntentExamples {
  examples: string[]
  counterExamples: string[]
}

/** What the model runs on: native for the phone, ONNX Runtime for Node in tests. */
export interface TextModel {
  load(): Promise<UnigramTokenizer>
  hiddenState(ids: number[]): Promise<Float32Array>
  unload(): Promise<void>
}

const phoneModel: TextModel = {
  async load() {
    await offlineSpeechModelService.downloadIntentModel()
    await BluetoothSdk.loadTextEmbedder(intentModelManager.modelPath())
    return new UnigramTokenizer(readTokenizerJson(await RNFS.readFile(intentModelManager.tokenizerPath(), "utf8")))
  },
  async hiddenState(ids) {
    return Float32Array.from(await BluetoothSdk.textHiddenState(ids))
  },
  unload: () => BluetoothSdk.unloadTextEmbedder(),
}

/**
 * Miniapp intents (`transcription.onIntent`), scored on the phone: one model for every miniapp, loaded while any of
 * them watches an intent and released when the last watch ends. Each watch is a head fitted on its own examples.
 */
export class TextIntents {
  private readonly heads = new Map<string, IntentHead>()
  /** Watches being set up, each by its own token: the model stays loaded for them, and an unwatch cancels them. */
  private readonly pending = new Map<string, object>()
  private tokenizer?: Promise<UnigramTokenizer>
  private unloading?: Promise<void>

  constructor(private readonly model: TextModel = phoneModel) {}

  /** Starts watching an intent for `owner` (a miniapp's package) under `id`; resolves once it can be scored. */
  async watch(owner: string, id: string, {examples, counterExamples}: IntentExamples): Promise<void> {
    if (!examples.length || !counterExamples.length) throw new Error("onIntent needs examples and counterExamples")
    const watch = key(owner, id)
    const token = {}
    this.pending.set(watch, token)
    try {
      const embed = (texts: string[]) => Promise.all(texts.map((text) => this.embed(text)))
      const head = IntentHead.fit(await embed(examples), await embed(counterExamples))
      // An unwatch, or a newer watch under the same id, came while it was being fitted.
      if (this.pending.get(watch) === token) this.heads.set(watch, head)
    } finally {
      if (this.pending.get(watch) === token) this.pending.delete(watch)
      await this.releaseIfIdle()
    }
  }

  /** The probability that `text` means watch `id`'s intent; null when that watch has ended. */
  async score(owner: string, id: string, text: string): Promise<number | null> {
    const head = this.heads.get(key(owner, id))
    if (!head) return null
    return head.score(await this.embed(text))
  }

  async unwatch(owner: string, id: string): Promise<void> {
    this.heads.delete(key(owner, id))
    this.pending.delete(key(owner, id))
    await this.releaseIfIdle()
  }

  /** Ends every watch of a miniapp that stopped. */
  async unwatchAll(owner: string): Promise<void> {
    for (const watches of [this.heads, this.pending])
      for (const watch of watches.keys()) if (watch.startsWith(`${owner}\n`)) watches.delete(watch)
    await this.releaseIfIdle()
  }

  private async embed(text: string): Promise<Embedding> {
    await this.unloading
    this.tokenizer ??= this.model.load().catch((error) => {
      this.tokenizer = undefined
      throw error
    })
    const ids = (await this.tokenizer).encode(INTENT_MODEL.prefix + text.trim())
    // The model takes 512 tokens at most: a longer text keeps its start and its end-of-text token.
    if (ids.length > MAX_TOKENS) ids.splice(MAX_TOKENS - 1, ids.length - MAX_TOKENS)
    return embeddingOf(await this.model.hiddenState(ids), ids.length)
  }

  private async releaseIfIdle(): Promise<void> {
    if (this.heads.size || this.pending.size || !this.tokenizer) return
    const loaded = this.tokenizer
    this.tokenizer = undefined
    this.unloading = loaded
      .then(() => this.model.unload())
      .catch((error) => console.warn("INTENTS: releasing the model failed:", error))
      .finally(() => (this.unloading = undefined))
    await this.unloading
  }
}

const MAX_TOKENS = 512

const key = (owner: string, id: string) => `${owner}\n${id}`

const textIntents = new TextIntents()
export default textIntents
