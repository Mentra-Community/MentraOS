import {describe, expect, test} from "bun:test"

import {CaptionsFormatter} from "./CaptionsFormatter"

describe("CaptionsFormatter speaker labels", () => {
  test("the same speaker's next sentence joins the line without a new label", () => {
    const formatter = new CaptionsFormatter()
    formatter.processTranscription("Hello", false, "1", true)
    formatter.processTranscription("Hello.", true, "1", false)

    const interim = formatter.processTranscription("How are", false, "1", false)
    expect(interim.displayText).toBe("[1]: Hello. How are")

    const final = formatter.processTranscription("How are you?", true, "1", false)
    expect(final.displayText).toBe("[1]: Hello. How are you?")
  })

  test("a change carried only by the interim starts a new labelled line", () => {
    const formatter = new CaptionsFormatter()
    formatter.processTranscription("Hello.", true, "1", true)

    expect(formatter.processTranscription("Hi", false, "2", true).displayText).toBe("[1]: Hello.\n[2]: Hi")
    expect(formatter.processTranscription("Hi there.", true, "2", false).displayText).toBe(
      "[1]: Hello.\n[2]: Hi there.",
    )
  })

  test("a speaker who returns gets a new labelled line", () => {
    const formatter = new CaptionsFormatter()
    formatter.processTranscription("Hello.", true, "1", true)
    formatter.processTranscription("Hi.", true, "2", false)
    formatter.processTranscription("Bye", false, "1", true)

    expect(formatter.processTranscription("Bye.", true, "1", false).displayText).toBe(
      "[1]: Hello.\n[2]: Hi.\n[1]: Bye.",
    )
  })

  test("an interim that flips to another speaker and back leaves no label", () => {
    const formatter = new CaptionsFormatter()
    formatter.processTranscription("Hello.", true, "1", true)
    formatter.processTranscription("How", false, "2", true)

    expect(formatter.processTranscription("How are", false, "1", true).displayText).toBe("[1]: Hello. How are")
    expect(formatter.processTranscription("How are you?", true, "1", false).displayText).toBe(
      "[1]: Hello. How are you?",
    )
  })

  test("clear() labels the first sentence again", () => {
    const formatter = new CaptionsFormatter()
    formatter.processTranscription("Hello.", true, "1", true)
    formatter.clear()

    expect(formatter.processTranscription("Again", false, "1", false).displayText).toBe("[1]: Again")
    expect(formatter.processTranscription("Again.", true, "1", false).displayText).toBe("[1]: Again.")
  })

  test("an empty final that redraws the history keeps the last speaker", () => {
    const formatter = new CaptionsFormatter()
    formatter.processTranscription("Hello.", true, "1", true)

    expect(formatter.processTranscription("", true, undefined, false).displayText).toBe("[1]: Hello.")
    expect(formatter.processTranscription("More.", true, "1", false).displayText).toBe("[1]: Hello. More.")
  })
})
