/**
 * Recorder on the miniapp harness: its real background (`RecorderController`, as `background/index.ts` starts it) on
 * a fake phone and glasses.
 *
 * A scenario's `recordings` are what the phone already holds: each is put in the fake phone's file storage with its
 * title, length and transcript, as the background saves one. The fake phone dates a file when it is stored, so the
 * background's list is answered with the same files dated as the scenario says. One marked `cloud` is also in the
 * background's index as backed up to the person's account.
 */
import {join} from "node:path"

import type {BlobMeta} from "@mentra/miniapp/background"
import type {Miniapp, Scenario} from "@mentra/miniapp-harness"

import {RecorderController} from "../src/background/controllers/RecorderController"
import {itemOfBlob} from "../src/background/library"

/** A recording the phone holds when the scenario starts. */
export interface Recording {
  key: string
  title: string
  /** When it was made (ISO). */
  at: string
  durationMs: number
  transcript?: string
  /** Already backed up to the person's Mentra account. */
  cloud?: boolean
}

export interface RecorderScenario extends Scenario {
  recordings?: Recording[]
}

const SAMPLE_RATE = 16_000
/** A WAV file's header alone: no scenario plays the audio itself. */
const SILENCE = new Uint8Array(44)

export const recorder: Miniapp<RecorderScenario> = {
  packageName: "com.mentra.recorder",
  ui: join(import.meta.dir, "../dist/ui"),
  start: async (fake, scenario) => {
    const {blob} = fake.session
    const madeAt = new Map<string, number>()
    for (const recording of scenario.recordings ?? []) {
      madeAt.set(recording.key, new Date(recording.at).getTime())
      await blob.set(recording.key, SILENCE, {
        name: `${recording.title}.wav`,
        mimeType: "audio/wav",
        meta: {
          title: recording.title,
          durationMs: recording.durationMs,
          sampleRate: SAMPLE_RATE,
          ...(recording.transcript ? {transcript: recording.transcript} : {}),
        },
      })
      const file = recording.cloud ? await blob.stat(recording.key) : null
      if (file) {
        const item = itemOfBlob({...file, createdAt: madeAt.get(recording.key) ?? file.createdAt})
        await fake.session.storage.set(`rec:${recording.key}`, JSON.stringify({item, cloud: true}))
      }
    }
    if (madeAt.size > 0) {
      fake.answer(blob.list, async () => {
        const files: BlobMeta[] = []
        for (const key of await blob.keys()) {
          const file = await blob.stat(key)
          if (file) files.push({...file, createdAt: madeAt.get(key) ?? file.createdAt})
        }
        return files
      })
    }
    void new RecorderController(fake.session).start()
  },
}
