import {expect, mock, test} from "bun:test"
import * as ort from "onnxruntime-node"

mock.module("@mentra/bluetooth-sdk/internal", () => ({default: {}}))
mock.module("@dr.pogodin/react-native-fs", () => ({}))
mock.module("../../OfflineSpeechModelService", () => ({default: {}}))

const {TextIntents} = await import("../TextIntents")
const {readTokenizerJson, UnigramTokenizer} = await import("../unigramTokenizer")
const {default: accuracySet} = await import("./accuracy.fixture.json")
const {modelPath, tokenizerJson} = await import("./modelFiles")

/** The phone's model, run by ONNX Runtime for Node. */
async function nodeModel() {
  const session = await ort.InferenceSession.create(await modelPath())
  return {
    load: async () => new UnigramTokenizer(readTokenizerJson(await tokenizerJson())),
    async hiddenState(ids: number[]) {
      const shape = [1, ids.length]
      const output = await session.run({
        input_ids: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), shape),
        attention_mask: new ort.Tensor("int64", new BigInt64Array(ids.length).fill(1n), shape),
        token_type_ids: new ort.Tensor("int64", new BigInt64Array(ids.length), shape),
      })
      return output.last_hidden_state.data as Float32Array
    },
    unload: async () => {},
  }
}

/**
 * The tokenizer, model and head the phone runs, on English and Spanish requests to start an inspection and hard
 * negatives near them (accuracy.fixture.json: tense, negation, the same verb about something else, a miniapp's own
 * spoken lines). The examples a miniapp would give are disjoint from the sentences tested.
 */
test("tells start requests from talk near them", async () => {
  const intents = new TextIntents(await nodeModel())
  await intents.watch("app", "start", {
    examples: accuracySet.examples.positive,
    counterExamples: accuracySet.examples.negative,
  })
  const missed: string[] = []
  const falseStarts: string[] = []
  for (const text of accuracySet.test.positive)
    if ((await intents.score("app", "start", text))! < 0.5) missed.push(text)
  for (const text of accuracySet.test.negative)
    if ((await intents.score("app", "start", text))! >= 0.5) falseStarts.push(text)
  const total = accuracySet.test.positive.length + accuracySet.test.negative.length
  console.log(`intent accuracy ${(1 - (missed.length + falseStarts.length) / total).toFixed(3)}, missed:`, missed)
  expect(falseStarts).toEqual([])
  expect(missed.length / total).toBeLessThanOrEqual(0.07)
}, 600_000)
