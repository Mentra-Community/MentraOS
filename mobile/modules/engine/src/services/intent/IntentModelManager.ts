import * as RNFS from "@dr.pogodin/react-native-fs"

import type {DownloadProgress} from "../STTModelManager"
import {INTENT_MODEL, type IntentModelFile} from "./intentModel"

/**
 * The on-phone intent model's files, as a Speech-page model: downloaded once (each file checked against its
 * pinned SHA-256), then moved into place in one rename. Native loads `modelPath()`; the Engine reads the tokenizer.
 */
class IntentModelManager {
  private download?: Promise<void>

  get code(): string {
    return INTENT_MODEL.code
  }

  private get folder(): string {
    return `${RNFS.DocumentDirectoryPath}/intent_models/${INTENT_MODEL.code}`
  }

  modelPath(): string {
    return `${this.folder}/${INTENT_MODEL.files.model.name}`
  }

  tokenizerPath(): string {
    return `${this.folder}/${INTENT_MODEL.files.tokenizer.name}`
  }

  async isModelAvailable(): Promise<boolean> {
    for (const file of Object.values(INTENT_MODEL.files)) {
      if (!(await RNFS.exists(`${this.folder}/${file.name}`))) return false
    }
    return true
  }

  /** Downloads the model if it is missing. Concurrent callers share one download. */
  downloadModel(onProgress?: (progress: DownloadProgress) => void): Promise<void> {
    this.download ??= this.downloadOnce(onProgress).finally(() => (this.download = undefined))
    return this.download
  }

  private async downloadOnce(onProgress?: (progress: DownloadProgress) => void): Promise<void> {
    if (await this.isModelAvailable()) return
    const parent = `${RNFS.DocumentDirectoryPath}/intent_models`
    const staging = `${parent}/.staging-${INTENT_MODEL.code}-${Date.now()}`
    const files = Object.values(INTENT_MODEL.files)
    const total = files.reduce((sum, file) => sum + file.size, 0)
    let done = 0
    try {
      await RNFS.mkdir(staging, {NSURLIsExcludedFromBackupKey: true})
      for (const file of files) {
        await this.fetch(file, `${staging}/${file.name}`, (bytes) => {
          const bytesWritten = done + bytes
          onProgress?.({
            jobId: 0,
            bytesWritten,
            contentLength: total,
            percentage: Math.round((bytesWritten / total) * 100),
          })
        })
        done += file.size
      }
      if (await RNFS.exists(this.folder)) await RNFS.unlink(this.folder)
      await RNFS.moveFile(staging, this.folder)
    } finally {
      if (await RNFS.exists(staging)) await RNFS.unlink(staging).catch(() => undefined)
    }
  }

  private async fetch(file: IntentModelFile, to: string, onBytes: (bytes: number) => void): Promise<void> {
    const result = await RNFS.downloadFile({
      fromUrl: file.url,
      toFile: to,
      progress: (res) => onBytes(res.bytesWritten),
      progressDivider: 5,
      connectionTimeout: 30000,
      readTimeout: 30000,
    }).promise
    if (result.statusCode !== 200)
      throw new Error(`Intent model download failed: ${file.name} HTTP ${result.statusCode}`)
    const digest = (await RNFS.hash(to, "sha256")).toLowerCase()
    if (digest !== file.sha256) throw new Error(`Intent model download is corrupt: ${file.name} (sha256 ${digest})`)
  }
}

const intentModelManager = new IntentModelManager()
export default intentModelManager
