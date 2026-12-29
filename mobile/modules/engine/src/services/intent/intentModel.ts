/**
 * The on-phone intent model: multilingual-e5-small, its authors' int8 ONNX export and its tokenizer, pinned to one
 * Hugging Face commit. Measurements: design_docs/mobile/audio/on-phone-intent/research.md (Mentra monorepo).
 */

const REPO = "https://huggingface.co/intfloat/multilingual-e5-small/resolve/614241f622f53c4eeff9890bdc4f31cfecc418b3"

export interface IntentModelFile {
  /** Its name in the model's folder on the phone. */
  name: string
  url: string
  sha256: string
  size: number
}

export const INTENT_MODEL = {
  code: "intent-e5-small",
  displayName: "Intents",
  files: {
    model: {
      name: "model.int8.onnx",
      url: `${REPO}/onnx/model_qint8_avx512_vnni.onnx`,
      sha256: "dd476dd0c2514e9b9be83aeb3853fac0763e0bdf4a71645407587d77c48a2d88",
      size: 118_346_824,
    },
    tokenizer: {
      name: "tokenizer.json",
      url: `${REPO}/onnx/tokenizer.json`,
      sha256: "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
      size: 17_082_730,
    },
  } satisfies Record<string, IntentModelFile>,
  /** e5 embeds a sentence to compare with others ("query: "), not a passage to retrieve. */
  prefix: "query: ",
} as const
