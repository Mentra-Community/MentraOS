import {expect, mock, test} from "bun:test"

mock.module("@mentra/bluetooth-sdk/internal", () => ({default: {}}))
mock.module("@dr.pogodin/react-native-fs", () => ({}))
mock.module("../../OfflineSpeechModelService", () => ({default: {}}))

const {TextIntents} = await import("../TextIntents")
const {UnigramTokenizer} = await import("../unigramTokenizer")

/** A two-word model: "go" points one way, anything else the other. */
function fakeModel() {
  const calls = {load: 0, unload: 0, longest: 0}
  const tokenizer = new UnigramTokenizer({
    vocab: [
      ["<s>", 0],
      ["<pad>", 0],
      ["</s>", 0],
      ["<unk>", 0],
      ["▁go", -1],
      ["▁query:", -1],
    ],
    unkId: 3,
    bosId: 0,
    eosId: 2,
  })
  return {
    calls,
    model: {
      load: async () => (calls.load++, tokenizer),
      hiddenState: async (ids: number[]) => (
        (calls.longest = Math.max(calls.longest, ids.length)),
        Float32Array.from(ids.flatMap((id) => (id === 4 ? [1, 0] : id === 3 ? [0, 1] : [0, 0])))
      ),
      unload: async () => void calls.unload++,
    },
  }
}

test("loads the model for the first watch and releases it after the last", async () => {
  const {calls, model} = fakeModel()
  const intents = new TextIntents(model)
  await intents.watch("a", "1", {examples: ["go"], counterExamples: ["stay"]})
  await intents.watch("b", "1", {examples: ["go"], counterExamples: ["stay"]})
  expect(calls).toMatchObject({load: 1, unload: 0})
  expect((await intents.score("a", "1", "go"))!).toBeGreaterThan(0.5)
  expect((await intents.score("a", "1", "stay"))!).toBeLessThan(0.5)
  await intents.unwatch("a", "1")
  expect(await intents.score("a", "1", "go")).toBeNull()
  expect(calls.unload).toBe(0)
  await intents.unwatchAll("b")
  expect(calls).toMatchObject({load: 1, unload: 1})
  await intents.watch("a", "2", {examples: ["go"], counterExamples: ["stay"]})
  expect(calls).toMatchObject({load: 2, unload: 1})
})

test("needs examples and counter-examples", async () => {
  const intents = new TextIntents(fakeModel().model)
  expect(intents.watch("a", "1", {examples: ["go"], counterExamples: []})).rejects.toThrow()
})

test("an unwatch while a watch is set up cancels it and releases the model", async () => {
  for (const end of [
    (intents: InstanceType<typeof TextIntents>) => intents.unwatch("a", "1"),
    (intents: InstanceType<typeof TextIntents>) => intents.unwatchAll("a"),
  ]) {
    const {calls, model} = fakeModel()
    const intents = new TextIntents(model)
    const watching = intents.watch("a", "1", {examples: ["go"], counterExamples: ["stay"]})
    await end(intents)
    await watching
    expect(await intents.score("a", "1", "go")).toBeNull()
    expect(calls).toMatchObject({load: 1, unload: 1})
  }
})

test("a text longer than the model reads is cut to 512 tokens", async () => {
  const {calls, model} = fakeModel()
  const intents = new TextIntents(model)
  await intents.watch("a", "1", {examples: ["go"], counterExamples: ["stay"]})
  expect((await intents.score("a", "1", "go ".repeat(600)))!).toBeGreaterThan(0.5)
  expect(calls.longest).toBe(512)
})
