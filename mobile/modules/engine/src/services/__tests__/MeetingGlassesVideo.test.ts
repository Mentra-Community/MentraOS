import {describe, expect, mock, test} from "bun:test"
import type {GlassesWifiBinding, GlassesWifiEvent, GlassesWifiHold} from "@mentra/bluetooth-sdk/glasses-wifi"
import "./bluetoothSdkTestMock"
import type {GlassesStreamState} from "../GlassesStream"
import type {MeetingVideoDeps} from "../MeetingGlassesVideo"
const {GlassesStreamError} = await import("../GlassesStream")
const {createMeetingGlassesStream, meetingJoinFailure, meetingVideoProgress} = await import("../MeetingGlassesVideo")

const tick = async () => {
  for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const BINDING: GlassesWifiBinding = {
  ssid: "glasses",
  password: "pw",
  gateway: "192.168.43.1",
  phoneIpv4: "192.168.43.20",
}

describe("the meeting's glasses video", () => {
  test("the stream's state reads as the five-step checklist miniapps know", () => {
    const state: GlassesStreamState = {
      phase: "starting",
      generation: 0,
      steps: [
        {step: "link", status: "done", detail: "Phone is 192.168.43.20 on glasses"},
        {step: "receiver", status: "running", detail: "Joining Teams"},
        {step: "publish", status: "pending"},
        {step: "frame", status: "pending"},
      ],
    }
    const progress = meetingVideoProgress(state, {
      traceId: "t1",
      startedAt: Date.now(),
      preflight: [{step: "publish", status: "pending", detail: "Signing in to Teams…"}],
    })
    expect(progress.steps.map((step) => [step.step, step.status, step.detail])).toEqual([
      ["hotspot", "done", "Phone is 192.168.43.20 on glasses"],
      ["scopedJoin", "done", "Phone is 192.168.43.20 on glasses"],
      ["acsJoin", "running", "Joining Teams"],
      ["publish", "pending", "Signing in to Teams…"],
      ["live", "pending", undefined],
    ])
    expect(progress).toMatchObject({traceId: "t1", phase: "starting", mediaGeneration: 0})
  })

  test("a failure keeps the step and code miniapps classify", () => {
    const linkError = (code?: string) =>
      new GlassesStreamError("link", Object.assign(new Error("link failed"), code ? {code} : {}))
    expect(meetingJoinFailure(linkError("SOFTAP_WIFI_DISABLED"))).toMatchObject({
      step: "hotspot",
      code: "SOFTAP_WIFI_DISABLED",
    })
    expect(meetingJoinFailure(linkError())).toMatchObject({step: "hotspot", code: "HOTSPOT_FAILED"})
    expect(meetingJoinFailure(new GlassesStreamError("receiver", new Error("x")))).toMatchObject({
      step: "acsJoin",
      code: "ACS_JOIN_FAILED",
    })
    expect(meetingJoinFailure(new GlassesStreamError("publish", new Error("x")))).toMatchObject({
      code: "PUBLISH_FAILED",
    })
    expect(meetingJoinFailure(new GlassesStreamError("frame", new Error("x")))).toMatchObject({
      step: "live",
      code: "NO_FIRST_FRAME",
    })
  })

  test("joins the meeting once, binds its receiver again on a rebuild, and asks for a fresh frame", async () => {
    const listeners = new Set<(event: GlassesWifiEvent) => void>()
    const hold: GlassesWifiHold = {
      binding: BINDING,
      onChange: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      ready: async () => BINDING,
      release: async () => {},
    }
    const beforeJoin = async () => {}
    const deps: MeetingVideoDeps = {
      holdWifi: mock(async () => hold),
      beforeJoin,
      joinMeeting: mock(async () => {}),
      ingestUrl: () => "http://192.168.43.20:9000/whip",
      rebindIngest: mock(async () => "http://192.168.43.20:9001/whip"),
      firstFrame: mock(async () => {}),
      glassesLc3Uplink: () => true,
      startPublishing: mock(async () => undefined),
      stopPublishing: mock(async () => {}),
      sleep: async () => {},
    }
    const stream = createMeetingGlassesStream({
      traceId: "t1",
      video: {width: 960, height: 540, fps: 30, maxBitrateBps: 1_500_000},
      deps,
      onState: () => {},
      onFailed: () => {},
      onPhotoPauseExpired: () => {},
    })
    await stream.start()
    expect((deps.holdWifi as ReturnType<typeof mock>).mock.calls[0][0]).toMatchObject({consumer: "mentra-call", beforeJoin, needsPhoneInternet: true})
    expect((deps.joinMeeting as ReturnType<typeof mock>).mock.calls[0][0]).toBe("192.168.43.20")
    expect((deps.startPublishing as ReturnType<typeof mock>).mock.calls[0][0]).toEqual({
      streamUrl: "http://192.168.43.20:9000/whip",
      ice: {stun: ""},
      traceId: "t1",
      captureAudio: false,
      // The meeting's own video, with no bitrate floor of the link's.
      video: {width: 960, height: 540, fps: 30, bitrate: 1_500_000},
    })
    expect((deps.firstFrame as ReturnType<typeof mock>).mock.calls[0][0]).toBe(false)

    stream.restart("the meeting's glasses video failed")
    await tick()
    expect(deps.joinMeeting).toHaveBeenCalledTimes(1)
    expect(deps.rebindIngest).toHaveBeenCalledTimes(1)
    expect((deps.startPublishing as ReturnType<typeof mock>).mock.calls[1][0].streamUrl).toBe(
      "http://192.168.43.20:9001/whip",
    )
    expect((deps.firstFrame as ReturnType<typeof mock>).mock.calls[1][0]).toBe(true)
    await stream.stop()
  })
})
