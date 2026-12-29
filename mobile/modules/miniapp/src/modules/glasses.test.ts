/// <reference types="bun-types" />

import {expect, test} from "bun:test"
import {MiniappStreamType} from "../protocol"
import type {MiniappSession} from "../session"
import type {WearData} from "./events"
import {GlassesModule} from "./glasses"

test("onWearState subscribes glasses_wear and hands each event to the handler", () => {
  const handlers = new Map<string, (data: unknown) => void>()
  let released = 0
  const session = {
    _subscribe: (stream: string, handler: (data: unknown) => void) => {
      handlers.set(stream, handler)
      return () => {
        released += 1
      }
    },
  } as unknown as MiniappSession
  const seen: WearData[] = []
  const off = new GlassesModule(session).onWearState((data) => seen.push(data))
  expect([...handlers.keys()]).toEqual([MiniappStreamType.GLASSES_WEAR])

  const worn: WearData = {
    state: "worn",
    wearDetectionEnabled: true,
    unwornPowerOffEnabled: false,
    unwornPowerOffTimeoutMs: 1_200_000,
    timestamp: 1,
  }
  handlers.get("glasses_wear")!(worn)
  expect(seen).toEqual([worn])
  off()
  expect(released).toBe(1)
})
