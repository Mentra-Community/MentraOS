/// <reference types="bun-types" />

import {expect, test} from "bun:test"

import {MiniappRequestType, MiniappStreamType} from "../protocol"
import type {MiniappSession} from "../session"
import {LinkModule} from "./link"

function mockSession() {
  const requests: Array<{payload: object; options?: object}> = []
  const subscribed: string[] = []
  const session = {
    sendRequest: (payload: object, options?: object) => {
      requests.push({payload, options})
      return Promise.resolve(undefined)
    },
    _subscribe: (stream: string) => {
      subscribed.push(stream)
      return () => {}
    },
  } as unknown as MiniappSession
  return {session, requests, subscribed}
}

test("openFast waits as long as the link takes, prompt included, and closeFast gives it back", async () => {
  const {session, requests} = mockSession()
  const link = new LinkModule(session)
  await link.openFast()
  await link.closeFast()
  expect(requests).toEqual([
    {payload: {type: MiniappRequestType.LINK_OPEN_FAST}, options: {timeoutMs: 0}},
    {payload: {type: MiniappRequestType.LINK_CLOSE_FAST}, options: undefined},
  ])
})

test("onChange hears the link state stream", () => {
  const {session, subscribed} = mockSession()
  new LinkModule(session).onChange(() => {})
  expect(subscribed).toEqual([MiniappStreamType.LINK_STATE])
})

function linkWithCachedState() {
  const handlers: Array<(data: unknown) => void> = []
  const session = {
    _subscribe: (_stream: string, handler: (data: unknown) => void) => {
      handlers.push(handler)
      return () => {}
    },
  } as unknown as MiniappSession
  const link = new LinkModule(session)
  link.onChange(() => {})
  handlers[0]({glasses: "connected", fast: "up"})
  return {link, handlers}
}

test("a listener added later hears the current state at once", async () => {
  const {link} = linkWithCachedState()
  const heard: unknown[] = []
  link.onChange((state) => heard.push(state))
  await Promise.resolve()
  expect(heard).toEqual([{glasses: "connected", fast: "up"}])
})

test("a listener that unsubscribes immediately gets no cached state", async () => {
  const {link} = linkWithCachedState()
  const heard: unknown[] = []
  const unsubscribe = link.onChange((state) => heard.push(state))
  unsubscribe()
  await Promise.resolve()
  expect(heard).toEqual([])
})

test("a live update supersedes a pending cached state", async () => {
  const {link, handlers} = linkWithCachedState()
  const heard: unknown[] = []
  link.onChange((state) => heard.push(state))
  const down = {glasses: "connected", fast: "down"}
  for (const handler of handlers) handler(down)
  await Promise.resolve()
  expect(heard).toEqual([down])
})
