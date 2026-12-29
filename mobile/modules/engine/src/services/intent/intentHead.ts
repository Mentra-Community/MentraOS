/**
 * One intent, learnt on the phone from a miniapp's examples and counter-examples: a logistic regression on their
 * sentence embeddings. `score` is the probability that a sentence means what the examples mean.
 */

/** A unit-length sentence embedding. */
export type Embedding = Float32Array

/** The L2 strength; fitted like scikit-learn's LogisticRegression(C=10), which the measurements used. */
const C = 10
const STEPS = 2000
const RATE = 1

export class IntentHead {
  private constructor(private readonly weights: Float32Array, private readonly bias: number) {}

  static fit(examples: Embedding[], counterExamples: Embedding[]): IntentHead {
    if (!examples.length || !counterExamples.length) throw new Error("an intent needs examples and counter-examples")
    const rows = [...examples, ...counterExamples]
    const labels = rows.map((_, i) => (i < examples.length ? 1 : 0))
    const size = rows[0].length
    const weights = new Float32Array(size)
    let bias = 0
    const gradient = new Float64Array(size)
    // Gradient descent on the mean log loss plus the penalty scikit-learn's C stands for (1 / (C * rows)).
    for (let step = 0; step < STEPS; step++) {
      gradient.fill(0)
      let biasGradient = 0
      rows.forEach((row, i) => {
        const error = sigmoid(dot(weights, row) + bias) - labels[i]
        for (let j = 0; j < size; j++) gradient[j] += error * row[j]
        biasGradient += error
      })
      for (let j = 0; j < size; j++) weights[j] -= RATE * (gradient[j] / rows.length + weights[j] / (C * rows.length))
      bias -= (RATE * biasGradient) / rows.length
    }
    return new IntentHead(weights, bias)
  }

  score(sentence: Embedding): number {
    return sigmoid(dot(this.weights, sentence) + this.bias)
  }
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x))

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}
