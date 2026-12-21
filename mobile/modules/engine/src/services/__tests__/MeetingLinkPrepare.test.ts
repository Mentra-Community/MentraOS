/// <reference types="bun-types" />

import {describe, expect, mock, test} from "bun:test"

import type {GlassesWifiHold} from "@mentra/bluetooth-sdk/glasses-wifi"

import {glassesWifiStub} from "./bluetoothSdkTestMock"

// The real BgTimer drags react-native in; the expiry only needs a timer.
mock.module("../../utils/timers", () => ({
  BgTimer: {
    setTimeout: (callback: () => void, delayMs: number) => {
      const timer = setTimeout(callback, delayMs)
      ;(timer as {unref?: () => void}).unref?.()
      return timer as unknown as number
    },
    clearTimeout: (timerId: number) => clearTimeout(timerId),
  },
}))

const {MeetingLinkPrepare} = await import("../MeetingLinkPrepare")

function fakeHold() {
  const release = mock(async () => undefined)
  return {hold: {release} as unknown as GlassesWifiHold, release}
}

describe("MeetingLinkPrepare", () => {
  test("holds the link once per miniapp and gives it back on release", async () => {
    const {hold, release} = fakeHold()
    const take = mock(async () => hold)
    const links = new MeetingLinkPrepare(take)
    links.prepare("com.mentra.call")
    links.prepare("com.mentra.call")
    expect(take).toHaveBeenCalledTimes(1)
    await links.settled("com.mentra.call")
    await links.release("com.mentra.call")
    expect(release).toHaveBeenCalledTimes(1)
    await links.release("com.mentra.call")
    expect(release).toHaveBeenCalledTimes(1)
  })

  test("a link that cannot come up is forgotten, so the next prepare tries again", async () => {
    const take = mock(async (): Promise<GlassesWifiHold> => {
      throw new Error("no glasses")
    })
    const links = new MeetingLinkPrepare(take)
    links.prepare("com.mentra.call")
    await links.settled("com.mentra.call")
    links.prepare("com.mentra.call")
    expect(take).toHaveBeenCalledTimes(2)
    await links.release("com.mentra.call")
  })

  test("its own hold says the call needs the phone's internet", async () => {
    const {hold} = fakeHold()
    const take = mock(async (_options: unknown) => hold)
    glassesWifiStub.hold = take
    try {
      const links = new MeetingLinkPrepare()
      links.prepare("com.mentra.call")
      await links.settled("com.mentra.call")
      expect(take.mock.calls[0][0]).toMatchObject({consumer: "mentra-call-prepare", needsPhoneInternet: true})
      expect(take.mock.calls[0][0]).not.toHaveProperty("purpose")
      await links.release("com.mentra.call")
    } finally {
      glassesWifiStub.hold = undefined
    }
  })

  test("releasing while the link comes up aborts it", async () => {
    let signal: AbortSignal | undefined
    const links = new MeetingLinkPrepare(
      (given) =>
        new Promise((_, reject) => {
          signal = given
          given.addEventListener("abort", () => reject(new Error("aborted")))
        }),
    )
    links.prepare("com.mentra.call")
    await links.release("com.mentra.call")
    expect(signal?.aborted).toBe(true)
  })
})
