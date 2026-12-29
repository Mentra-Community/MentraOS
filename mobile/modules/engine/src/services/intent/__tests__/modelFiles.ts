/**
 * The intent model's files for tests: downloaded once into a cache folder (`MENTRA_INTENT_MODEL_DIR`, or
 * ~/.cache/mentra/intent-model) and checked against their pinned SHA-256.
 */

import {createHash} from "node:crypto"
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from "node:fs"
import {homedir} from "node:os"
import {join} from "node:path"

import {INTENT_MODEL, type IntentModelFile} from "../intentModel"

const dir = process.env.MENTRA_INTENT_MODEL_DIR ?? join(homedir(), ".cache", "mentra", "intent-model")

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

async function cached(file: IntentModelFile): Promise<string> {
  const path = join(dir, `${file.sha256}-${file.name}`)
  if (existsSync(path)) return path
  mkdirSync(dir, {recursive: true})
  const response = await fetch(file.url)
  if (!response.ok) throw new Error(`${file.url}: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (sha256(bytes) !== file.sha256) throw new Error(`${file.url}: SHA-256 mismatch`)
  writeFileSync(`${path}.part`, bytes)
  renameSync(`${path}.part`, path)
  return path
}

export const modelPath = () => cached(INTENT_MODEL.files.model)
export const tokenizerJson = async () => readFileSync(await cached(INTENT_MODEL.files.tokenizer), "utf8")
