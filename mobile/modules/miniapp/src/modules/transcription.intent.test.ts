/// <reference types="bun-types" />

import {expect, test} from "bun:test"

import {MiniappRequestType} from "../protocol"
import type {MiniappSession} from "../session"
import type {TranscriptionData} from "./events"
import {TranscriptionModule} from "./transcription"

/** A session whose phone scores each sentence `scores[text]`, or forgets the intent (null); `refuse` fails watches. */
function phone(scores: Record<string, number | null>, refuse = false) {
  const requests: Record<string, unknown>[] = []
  const listeners: {stream: string; handler: (data: TranscriptionData) => void; processing: unknown}[] = []
  const session = {
    _subscribe: (stream: string, handler: (data: TranscriptionData) => void, options: {processing?: unknown}) => {
      const listener = {stream, handler, processing: options?.processing}
      listeners.push(listener)
      return () => listeners.splice(listeners.indexOf(listener), 1)
    },
    sendRequest: async (payload: Record<string, unknown>) => {
      requests.push(payload)
      if (refuse && payload.type === MiniappRequestType.INTENT_WATCH) throw new Error("Unknown request")
      return payload.type === MiniappRequestType.INTENT_SCORE ? scores[payload.text as string] : undefined
    },
  } as unknown as MiniappSession
  const hear = async (text: string, isFinal = true) => {
    for (const {handler} of [...listeners]) handler({text, isFinal, language: "en-US"} as TranscriptionData)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  return {session, requests, listeners, hear}
}

const options = {examples: ["Start an inspection."], counterExamples: ["Don't start it yet."]}

test("scores each final on-device transcript and calls back on a match", async () => {
  const {session, requests, listeners, hear} = phone({"let's start one": 0.9, "start the engine": 0.1})
  const matches: unknown[] = []
  new TranscriptionModule(session).onIntent(options, (match) => matches.push(match))
  expect(listeners.map(({processing}) => processing)).toEqual(["localOnly"])
  await hear("let's sta", false)
  await hear("let's start one")
  await hear("start the engine")
  expect(matches).toEqual([{text: "let's start one", score: 0.9, language: "en-US"}])
  const [watch, ...rest] = requests
  expect(watch).toMatchObject({type: MiniappRequestType.INTENT_WATCH, ...options})
  expect(rest.map((request) => request.text)).toEqual(["let's start one", "start the engine"])
})

test("learns the intent again when the phone forgot it", async () => {
  const {session, requests, hear} = phone({hello: null})
  new TranscriptionModule(session).onIntent(options, () => {})
  await hear("hello")
  expect(requests.map(({type}) => type)).toEqual([
    MiniappRequestType.INTENT_WATCH,
    MiniappRequestType.INTENT_SCORE,
    MiniappRequestType.INTENT_WATCH,
  ])
})

test("stopping unwatches and stops listening", async () => {
  const {session, requests, listeners} = phone({})
  const stop = new TranscriptionModule(session).onIntent(options, () => {})
  stop()
  expect(listeners).toEqual([])
  expect(requests.at(-1)).toMatchObject({type: MiniappRequestType.INTENT_UNWATCH})
})

test("a watch the phone refuses stops listening", async () => {
  const {session, listeners, hear} = phone({}, true)
  new TranscriptionModule(session).onIntent(options, () => {})
  await hear("let's start one")
  expect(listeners).toEqual([])
})
