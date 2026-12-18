/// <reference types="bun-types" />

import {describe, expect, test} from "bun:test"

import {DEFAULT_SPEECH_GATE_OPTIONS, SpeechGate} from "../SpeechGate"

/** One frame every 10 ms from `from` to `to` (exclusive), each named by its time. */
function feed(gate: SpeechGate<number>, from: number, to: number, step = 10): number[] {
  const sent: number[] = []
  for (let t = from; t < to; t += step) sent.push(...gate.push(t, t))
  return sent
}

describe("SpeechGate", () => {
  test("defaults: 1.5 s pre-roll, 2 s hangover", () => {
    expect(DEFAULT_SPEECH_GATE_OPTIONS.preRollMs).toBe(1_500)
    expect(DEFAULT_SPEECH_GATE_OPTIONS.hangoverMs).toBe(2_000)
    expect(new SpeechGate().config.preRollMs).toBe(1_500)
  })

  test("sends nothing while nobody has spoken", () => {
    const gate = new SpeechGate<number>()
    expect(feed(gate, 0, 60_000)).toEqual([])
    expect(gate.isOpen(60_000)).toBe(false)
  })

  test("speech sends the pre-roll first, oldest first, then live frames", () => {
    const gate = new SpeechGate<number>({preRollMs: 1_000, hangoverMs: 500})
    feed(gate, 0, 61_000)
    gate.setSpeaking(true, 61_000)
    const sent = gate.push(61_000, 61_000)
    // The last second before speech (60_010..60_990), then the frame that arrived with it.
    expect(sent[0]).toBe(60_010)
    expect(sent.at(-2)).toBe(60_990)
    expect(sent.at(-1)).toBe(61_000)
    expect(sent).toHaveLength(100)
    // Nothing older than the pre-roll was kept.
    expect(sent.every((t) => t > 60_000)).toBe(true)
    expect(gate.push(61_010, 61_010)).toEqual([61_010])
  })

  test("keeps sending for the hangover after silence, then holds back", () => {
    const gate = new SpeechGate<number>({preRollMs: 1_000, hangoverMs: 2_000})
    gate.setSpeaking(true, 0)
    expect(feed(gate, 0, 3_000)).toHaveLength(300)
    gate.setSpeaking(false, 3_000)
    // 3_000..4_990 still goes out.
    expect(feed(gate, 3_000, 5_000)).toHaveLength(200)
    expect(gate.isOpen(4_999)).toBe(true)
    expect(gate.isOpen(5_000)).toBe(false)
    expect(feed(gate, 5_000, 8_000)).toEqual([])
  })

  test("speech during the hangover keeps the stream continuous", () => {
    const gate = new SpeechGate<number>({preRollMs: 1_000, hangoverMs: 2_000})
    gate.setSpeaking(true, 0)
    feed(gate, 0, 1_000)
    gate.setSpeaking(false, 1_000)
    feed(gate, 1_000, 2_500)
    gate.setSpeaking(true, 2_500)
    // A long utterance after a short pause is never cut by the earlier hangover.
    expect(feed(gate, 2_500, 10_000)).toHaveLength(750)
    expect(gate.buffered).toBe(0)
  })

  test("repeated silence reports don't extend or restart the hangover", () => {
    const gate = new SpeechGate<number>({preRollMs: 0, hangoverMs: 1_000})
    gate.setSpeaking(true, 0)
    gate.setSpeaking(false, 100)
    gate.setSpeaking(false, 900)
    expect(gate.isOpen(1_099)).toBe(true)
    expect(gate.isOpen(1_100)).toBe(false)
  })

  test("no pre-roll holds nothing", () => {
    const gate = new SpeechGate<number>({preRollMs: 0, hangoverMs: 0})
    feed(gate, 0, 1_000)
    expect(gate.buffered).toBe(0)
    gate.setSpeaking(true, 1_000)
    expect(gate.push(1_000, 1_000)).toEqual([1_000])
  })

  test("the frame cap bounds the pre-roll when frames arrive in a burst", () => {
    const gate = new SpeechGate<number>({preRollMs: 1_500, hangoverMs: 0, maxBufferedFrames: 50})
    for (let i = 0; i < 500; i++) gate.push(i, 0)
    expect(gate.buffered).toBe(50)
    gate.setSpeaking(true, 0)
    const sent = gate.push(500, 0)
    expect(sent[0]).toBe(450)
    expect(sent).toHaveLength(51)
  })

  test("thresholds are configurable at runtime and never negative", () => {
    const gate = new SpeechGate<number>()
    gate.configure({preRollMs: 200, hangoverMs: -5})
    expect(gate.config).toEqual({preRollMs: 200, hangoverMs: 0, maxBufferedFrames: 1_000})
    feed(gate, 0, 1_000)
    gate.setSpeaking(true, 1_000)
    // 810..990, then the live frame.
    expect(gate.push(1_000, 1_000)).toHaveLength(20)
  })

  test("bypass sends what was held, then the frame", () => {
    const gate = new SpeechGate<number>({preRollMs: 1_000})
    feed(gate, 0, 50)
    expect(gate.bypass(99)).toEqual([0, 10, 20, 30, 40, 99])
    expect(gate.bypass(100)).toEqual([100])
  })

  test("reset forgets held audio and the speech state", () => {
    const gate = new SpeechGate<number>({preRollMs: 1_000, hangoverMs: 2_000})
    feed(gate, 0, 500)
    gate.setSpeaking(true, 500)
    gate.reset()
    expect(gate.buffered).toBe(0)
    expect(gate.isOpen(500)).toBe(false)
    expect(gate.push(510, 510)).toEqual([])
  })
})
