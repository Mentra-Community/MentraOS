/**
 * The XLM-RoBERTa sentencepiece tokenizer (unigram), as Hugging Face's `tokenizer.json` describes it for
 * multilingual-e5-small: NFKC, runs of spaces made one, "▁" before each word, the most likely split of each word,
 * then `<s> … </s>`. Tests check its ids against Hugging Face's.
 */

const WORD_START = "▁"

export interface UnigramVocab {
  /** `[piece, log probability]`, by id. */
  vocab: [string, number][]
  unkId: number
  bosId: number
  eosId: number
}

/** Reads the parts of a Hugging Face `tokenizer.json` this tokenizer uses. */
export function readTokenizerJson(json: string): UnigramVocab {
  const parsed = JSON.parse(json) as {
    model: {type: string; vocab: [string, number][]; unk_id: number}
    added_tokens: {id: number; content: string}[]
  }
  if (parsed.model.type !== "Unigram") throw new Error(`not a unigram tokenizer: ${parsed.model.type}`)
  const special = (content: string) => {
    const token = parsed.added_tokens.find((added) => added.content === content)
    if (!token) throw new Error(`tokenizer has no ${content}`)
    return token.id
  }
  return {vocab: parsed.model.vocab, unkId: parsed.model.unk_id, bosId: special("<s>"), eosId: special("</s>")}
}

export class UnigramTokenizer {
  private readonly pieces = new Map<string, number>()
  private readonly scores: number[]
  private readonly longest: number
  private readonly unkScore: number

  constructor(private readonly model: UnigramVocab) {
    let longest = 0
    let lowest = 0
    this.scores = model.vocab.map(([piece, score], id) => {
      if (id !== model.unkId) this.pieces.set(piece, id)
      longest = Math.max(longest, piece.length)
      lowest = Math.min(lowest, score)
      return score
    })
    this.longest = longest
    // Sentencepiece's penalty for a character no piece covers.
    this.unkScore = lowest - 10
  }

  /** Token ids of `text`, with `<s>` and `</s>` around them. */
  encode(text: string): number[] {
    const ids = [this.model.bosId]
    for (const word of text.normalize("NFKC").trim().split(/ +/)) {
      if (word) ids.push(...this.splitWord(WORD_START + word))
    }
    ids.push(this.model.eosId)
    return ids
  }

  /** The most likely pieces of one word (Viterbi), unknown characters fused into one `<unk>`. */
  private splitWord(word: string): number[] {
    const chars = Array.from(word)
    const best = new Array<number>(chars.length + 1).fill(-Infinity)
    const from = new Array<{start: number; id: number}>(chars.length + 1)
    best[0] = 0
    for (let start = 0; start < chars.length; start++) {
      if (best[start] === -Infinity) continue
      let piece = ""
      let covered = false
      for (let end = start + 1; end <= Math.min(chars.length, start + this.longest); end++) {
        piece += chars[end - 1]
        const id = this.pieces.get(piece)
        if (id === undefined) continue
        if (end === start + 1) covered = true
        const score = best[start] + this.scores[id]
        if (score > best[end]) {
          best[end] = score
          from[end] = {start, id}
        }
      }
      if (!covered && best[start] + this.unkScore > best[start + 1]) {
        best[start + 1] = best[start] + this.unkScore
        from[start + 1] = {start, id: this.model.unkId}
      }
    }
    const ids: number[] = []
    for (let end = chars.length; end > 0; end = from[end].start) {
      const {id} = from[end]
      if (!(id === this.model.unkId && ids[0] === this.model.unkId)) ids.unshift(id)
    }
    return ids
  }
}
