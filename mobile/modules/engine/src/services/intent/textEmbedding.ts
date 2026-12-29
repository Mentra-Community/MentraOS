import type {Embedding} from "./intentHead"

/**
 * A sentence's embedding from the model's last hidden state (`tokens` rows of equal width): their mean, made
 * unit length, as e5 is trained to be compared.
 */
export function embeddingOf(hidden: Float32Array, tokens: number): Embedding {
  const width = hidden.length / tokens
  const mean = new Float32Array(width)
  for (let t = 0; t < tokens; t++) for (let i = 0; i < width; i++) mean[i] += hidden[t * width + i]
  let norm = 0
  for (let i = 0; i < width; i++) norm += mean[i] * mean[i]
  norm = Math.sqrt(norm)
  for (let i = 0; i < width; i++) mean[i] /= norm
  return mean
}
