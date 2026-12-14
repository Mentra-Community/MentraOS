import {expect, test} from "bun:test"

import {readTokenizerJson, UnigramTokenizer} from "../unigramTokenizer"
import fixture from "./tokenizer.fixture.json"
import {tokenizerJson} from "./modelFiles"

// tokenizer.fixture.json: Hugging Face `tokenizers`' ids for the model's tokenizer.json, for the accuracy set's
// sentences and some harder text (accents, Ukrainian, Japanese, emoji, full-width letters, digits).
test("gives Hugging Face's ids", async () => {
  const tokenizer = new UnigramTokenizer(readTokenizerJson(await tokenizerJson()))
  const wrong = fixture.filter(({text, ids}) => JSON.stringify(tokenizer.encode(text)) !== JSON.stringify(ids))
  expect(wrong.map(({text}) => text)).toEqual([])
}, 120_000)
