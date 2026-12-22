/// <reference types="bun-types" />

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from "bun:test"

const settingsSubscribe = mock(() => () => {})
const coreSubscribe = mock(() => () => {})
let preferredMic = "glasses"
let currentMic: string | null = "glasses"
let micRanking: string[] = ["glasses"]
let glassesConnected = true

mock.module("../../stores/settings", () => ({
  SETTINGS: {preferred_mic: {key: "preferred_mic"}},
  useSettingsStore: {
    getState: () => ({
      getSetting: () => preferredMic,
    }),
    subscribe: settingsSubscribe,
  },
}))

mock.module("../../stores/core", () => ({
  useCoreStore: {
    getState: () => ({currentMic, micRanking}),
    subscribe: coreSubscribe,
  },
}))

mock.module("../../stores/glasses", () => ({
  isGlassesConnected: () => glassesConnected,
  useGlassesStore: {
    getState: () => ({connection: {}}),
  },
}))

const openStream = mock(async (_request: {streamId: string; sampleRate: number; channels: number}) => {})
const abortStream = mock(async () => {})
const writeStreamChunk = mock(async (_streamId: string, _base64: string) => ({bufferedMs: 0}))
mock.module("../AudioPlaybackService", () => ({
  default: {openStream, abortStream, writeStreamChunk},
}))

mock.module("expo-audio", () => ({
  createAudioPlayer: () => ({}),
  setAudioModeAsync: async () => {},
}))
import {reactNative} from "./reactNativeTestMock"

reactNative.Platform = {OS: "android"}
import {bluetoothSdk} from "./bluetoothSdkTestMock"

const {
  default: acsMeetingService,
  glassesLc3UplinkSupported,
  SOFTAP_LC3_AUDIO_DELAY_MS,
  pcmToBase64,
  parseAcsOutgoingVideo,
  parseAcsVideoSource,
  parseMeetingParticipants,
  ACS_CALL_MIC,
  GLASSES_MIC_UNAVAILABLE,
  resolveAcsAudioSource,
  setAcsMeetingNativeForTests,
  setAcsMeetingPhoneNetworkForTests,
  setSoftapBleLc3UplinkForTests,
  teamsUserObjectId,
  unansweredReason,
} = require("../AcsMeetingService") as typeof import("../AcsMeetingService")

const workDirectory = require("../WorkDirectory").default as typeof import("../WorkDirectory").default
const micSessionManager = require("../MicSessionManager").default as typeof import("../MicSessionManager").default

type PhoneNetworkInfo = import("../AcsMeetingService").PhoneNetworkInfo

function fakePhoneNetwork() {
  const listeners = new Set<(state: PhoneNetworkInfo) => void>()
  return {
    addEventListener: (listener: (state: PhoneNetworkInfo) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    emit: (state: PhoneNetworkInfo) => listeners.forEach((listener) => listener(state)),
    get size() {
      return listeners.size
    },
  }
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

type NativeJoin = {
  meetingUrl: string
  token: string
  whepUrl: string
  videoSource: {type: string; url?: string; ssid?: string; passphrase?: string}
  displayName?: string
  audioSource?: "glasses" | "phone"
  video?: {width: number; height: number; fps: number; maxBitrateBps: number}
}

function fakeNative() {
  const listeners = new Map<string, (event: Record<string, unknown>) => void>()
  const join = mock(async (options: NativeJoin) => ({
    state: "connected" as const,
    muted: false,
    provider: "acs-teams" as const,
    audioSource: options.audioSource,
    activeStream: options.audioSource === "phone" ? ("local" as const) : ("virtual" as const),
    audioSafety: "safe" as const,
  }))
  const leave = mock(async () => {})
  const setMuted = mock(async (muted: boolean) => ({state: "connected" as const, muted}))
  const setAudioSource = mock(async (source: "glasses" | "phone") => ({
    state: "connected" as const,
    muted: false,
    audioSource: source,
  }))
  const updateVideoSource = mock(async () => {})
  const restartVideoSource = mock(async () => {})
  const getState = mock(async () => ({state: "idle" as const, muted: false}))
  return {
    join,
    leave,
    setMuted,
    setAudioSource,
    updateVideoSource,
    restartVideoSource,
    getState,
    addListener: (event: string, listener: (event: Record<string, unknown>) => void) => {
      listeners.set(event, listener)
      return {remove: () => listeners.delete(event)}
    },
    emit: (event: string, payload: Record<string, unknown>) => listeners.get(event)?.(payload),
    /** The handler currently bound, kept so a test can fire it after it was unregistered. */
    handlerFor: (event: string) => listeners.get(event),
  }
}

describe("AcsMeetingService", () => {
  for (const identity of [
    {identityMode: "teams-user" as const},
    {identityMode: "guest" as const, guestReason: "teams-license-unavailable" as const},
  ]) test(`preserves ${identity.identityMode} identity across joins, state reads and native events`, async () => {
    const native = {...fakeNative(), supportsTeamsIdentity: () => true}
    setAcsMeetingNativeForTests(native)
    const seen: unknown[] = []
    acsMeetingService.setStateHandler((_pkg, state) => seen.push(state))
    const state = await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"}, token: "host-token", identity,
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    expect(native.join).toHaveBeenCalledWith(expect.objectContaining({identityMode: identity.identityMode}))
    expect(state).toMatchObject(identity)
    expect(await acsMeetingService.readState("com.mentra.call")).toMatchObject(identity)
    native.emit("onState", {state: "connected", muted: true})
    expect(seen.at(-1)).toMatchObject({...identity, muted: true})
    acsMeetingService.setStateHandler(() => {})
  })

  test("does not hand employee credentials to a guest-only native binary", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    await expect(acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"}, token: "employee-token",
      identity: {identityMode: "teams-user"},
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })).rejects.toThrow("Update the Mentra App")
    expect(native.join).not.toHaveBeenCalled()
    expect(acsMeetingService.ownerPackage()).toBeNull()
  })

  describe("calling a person", () => {
    const callee = {kind: "teams-user" as const, objectId: "colleague-oid"}
    const whep = {type: "whep" as const, url: "https://example.com/whep"}

    test("rings the Teams user, not a meeting link", async () => {
      const native = {...fakeNative(), supportsTeamsIdentity: () => true}
      setAcsMeetingNativeForTests(native)
      await acsMeetingService.join("com.mentra.call", {
        target: callee, token: "teams-user-token", identity: {identityMode: "teams-user"}, videoSource: whep,
      })
      const options = native.join.mock.calls[0][0] as NativeJoin & {callee?: unknown}
      expect(options.callee).toEqual({teamsUserId: "colleague-oid"})
      expect(options).not.toHaveProperty("meetingUrl")
      await acsMeetingService.leave("com.mentra.call")
    })

    test("a guest can't ring a person", async () => {
      const native = {...fakeNative(), supportsTeamsIdentity: () => true}
      setAcsMeetingNativeForTests(native)
      await expect(acsMeetingService.join("com.mentra.call", {
        target: callee, token: "guest-token",
        identity: {identityMode: "guest", guestReason: "teams-license-unavailable"}, videoSource: whep,
      })).rejects.toThrow("own Teams identity")
      expect(native.join).not.toHaveBeenCalled()
      expect(acsMeetingService.ownerPackage()).toBeNull()
    })

    for (const [code, subcode, reason] of [
      [487, 10004, "no-answer"],
      [408, 4506, "no-answer"],
      [603, 0, "declined"],
      [487, 10024, "declined"],
      [480, 10037, "unavailable"],
      [480, 10076, "unavailable"],
      [480, 10077, "unavailable"],
      [480, 10078, "unavailable"],
      [404, 0, "unavailable"],
      [408, 10057, "unavailable"],
      [486, 0, "busy"],
      [403, 0, "blocked"],
      // What a Teams calling policy that disallows private calls ends the call with (Dec 21).
      [403, 10323, "blocked"],
    ] as const) {
      test(`says why a call that was never answered ended (${code}/${subcode}: ${reason})`, async () => {
        const native = {...fakeNative(), supportsTeamsIdentity: () => true}
        native.join.mockImplementation(async () => ({state: "connecting", muted: false}) as never)
        setAcsMeetingNativeForTests(native)
        const seen: Array<Record<string, unknown>> = []
        acsMeetingService.setStateHandler((_pkg, state) => seen.push(state as never))
        await acsMeetingService.join("com.mentra.call", {
          target: callee, token: "t", identity: {identityMode: "teams-user"}, videoSource: whep,
        })
        native.emit("onState", {state: "ringing", muted: false})
        native.emit("onState", {state: "disconnected", muted: false, endReason_code: code, endReason_subcode: subcode})
        expect(seen.map((state) => state.state)).toEqual(["ringing", "disconnected"])
        expect(seen.at(-1)?.unanswered).toBe(reason)
        acsMeetingService.setStateHandler(() => {})
        await acsMeetingService.leave("com.mentra.call")
      })
    }

    // The order LocalMiniappRuntime relies on: the state handler hears how the call ended before the
    // first-frame wait rejects, and the service's own state is idle again soon after.
    test("a call blocked before the first frame reaches the state handler before the service resets", async () => {
      const native = {...fakeNative(), supportsTeamsIdentity: () => true}
      native.join.mockImplementation(async () => ({state: "connecting", muted: false}) as never)
      setAcsMeetingNativeForTests(native)
      const order: string[] = []
      acsMeetingService.setStateHandler((_pkg, state) => order.push(`state:${state.state}:${state.unanswered}`))
      await acsMeetingService.join("com.mentra.call", {
        target: callee, token: "t", identity: {identityMode: "teams-user"}, videoSource: {type: "softap"},
      })
      const waiting = acsMeetingService.waitForFirstFrame(60_000).catch(() => order.push("frame:rejected"))
      native.emit("onState", {state: "disconnected", muted: false, endReason_code: 403, endReason_subcode: 10323})
      await waiting
      await flush()
      expect(order).toEqual(["state:disconnected:blocked", "frame:rejected"])
      expect(acsMeetingService.getState().state).toBe("idle")
      acsMeetingService.setStateHandler(() => {})
      await acsMeetingService.leave("com.mentra.call")
    })

    test("an answered call, the caller hanging up first, or a meeting has no unanswered reason", async () => {
      const native = {...fakeNative(), supportsTeamsIdentity: () => true}
      native.join.mockImplementation(async () => ({state: "connecting", muted: false}) as never)
      setAcsMeetingNativeForTests(native)
      const seen: Array<Record<string, unknown>> = []
      acsMeetingService.setStateHandler((_pkg, state) => seen.push(state as never))
      await acsMeetingService.join("com.mentra.call", {
        target: callee, token: "t", identity: {identityMode: "teams-user"}, videoSource: whep,
      })
      native.emit("onState", {state: "connected", muted: false})
      native.emit("onState", {state: "disconnected", muted: false, endReason_code: 603, endReason_subcode: 0})
      expect(seen.at(-1)).not.toHaveProperty("unanswered")
      await acsMeetingService.leave("com.mentra.call")

      await acsMeetingService.join("com.mentra.call", {
        target: callee, token: "t", identity: {identityMode: "teams-user"}, videoSource: whep,
      })
      native.emit("onState", {state: "disconnected", muted: false, endReason_code: 487, endReason_subcode: 0})
      expect(seen.at(-1)).not.toHaveProperty("unanswered")
      await acsMeetingService.leave("com.mentra.call")

      await acsMeetingService.join("com.mentra.call", {
        target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"}, token: "t",
        identity: {identityMode: "teams-user"}, videoSource: whep,
      })
      native.emit("onState", {state: "disconnected", muted: false, endReason_code: 603, endReason_subcode: 0})
      expect(seen.at(-1)).not.toHaveProperty("unanswered")
      acsMeetingService.setStateHandler(() => {})
      await acsMeetingService.leave("com.mentra.call")
    })
  })

  describe("adding a person to a call", () => {
    const COLLEAGUE = "9b1e0000-0000-0000-0000-000000000001"
    const ADDED = "9b1e0000-0000-0000-0000-000000000002"
    const whep = {type: "whep" as const, url: "https://example.com/whep"}
    const person = (id: string, state: string, displayName: string | null = null) => ({
      id: `8:orgid:${id}`, displayName, state, isMuted: false, isSpeaking: false,
    })

    async function inCall(
      extra: Record<string, unknown>,
      target: Parameters<typeof acsMeetingService.join>[1]["target"] = {kind: "teams-user", objectId: COLLEAGUE},
    ) {
      const native = {...fakeNative(), supportsTeamsIdentity: () => true, ...extra}
      setAcsMeetingNativeForTests(native as never)
      const seen: Array<Record<string, any>> = []
      acsMeetingService.setStateHandler((_pkg, state) => seen.push(state as never))
      await acsMeetingService.join("com.mentra.call", {
        target, token: "t", identity: {identityMode: "teams-user"}, videoSource: whep,
      })
      native.emit("onState", {
        state: "connected", muted: false, participants: [person(COLLEAGUE, "connected", "Alex Kim")],
      })
      return {native, last: () => seen.at(-1)!}
    }

    afterEach(async () => {
      acsMeetingService.setStateHandler(() => {})
      await acsMeetingService.leave("com.mentra.call")
    })

    test("is offered only in a connected call to a person, on a native that can", async () => {
      const addTeamsUser = mock(async () => ({joined: true}))
      const call = await inCall({addTeamsUser})
      expect(call.last().canAddContact).toBe(true)
      call.native.emit("onState", {state: "disconnected", muted: false})
      expect(call.last()).not.toHaveProperty("canAddContact")
      await acsMeetingService.leave("com.mentra.call")

      expect((await inCall({})).last()).not.toHaveProperty("canAddContact")
      await acsMeetingService.leave("com.mentra.call")

      const meeting = {kind: "meeting" as const, meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"}
      expect((await inCall({addTeamsUser}, meeting)).last()).not.toHaveProperty("canAddContact")
      await expect(acsMeetingService.addTeamsUser("com.mentra.call", ADDED)).rejects.toThrow("can't be added")
      expect(addTeamsUser).not.toHaveBeenCalled()
    })

    test("says whether they joined, or why they didn't", async () => {
      const addTeamsUser = mock(async (_id: string): Promise<Record<string, unknown>> => ({joined: true}))
      await inCall({addTeamsUser})
      expect(await acsMeetingService.addTeamsUser("com.mentra.call", ADDED)).toEqual({joined: true})
      expect(addTeamsUser).toHaveBeenCalledWith(ADDED)
      // What Teams gave when a person added to a live call pressed Decline (Dec 22).
      addTeamsUser.mockImplementation(async () => ({joined: false, endReason_code: 603, endReason_subcode: 0}))
      expect(await acsMeetingService.addTeamsUser("com.mentra.call", ADDED)).toEqual({
        joined: false,
        unanswered: "declined",
      })
      addTeamsUser.mockImplementation(async () => ({joined: false}))
      expect(await acsMeetingService.addTeamsUser("com.mentra.call", ADDED)).toEqual({joined: false})
    })

    test("rings no one for another miniapp, or someone already in the call", async () => {
      const addTeamsUser = mock(async () => ({joined: true}))
      await inCall({addTeamsUser})
      await expect(acsMeetingService.addTeamsUser("com.other.app", ADDED)).rejects.toThrow("does not own")
      await expect(acsMeetingService.addTeamsUser("com.mentra.call", COLLEAGUE.toUpperCase())).rejects.toThrow(
        "already in this call",
      )
      expect(addTeamsUser).not.toHaveBeenCalled()
    })

    test("gives each person their contact ID, and their name while they ring", async () => {
      const contactFor = spyOn(workDirectory, "contactFor").mockImplementation((_pkg, objectId, name) =>
        objectId === ADDED ? {id: "c_added", name: "Jordan Lee"} : name ? {id: "c_other", name} : null,
      )
      try {
        const call = await inCall({})
        call.native.emit("onState", {
          state: "connected",
          muted: false,
          participants: [
            person(COLLEAGUE, "connected", "Alex Kim"),
            person(ADDED, "connecting"),
            {...person("x", "connected", "Guest"), id: "8:acs:guest"},
          ],
        })
        expect(
          call.last().participants.map(({contactId, displayName}: Record<string, unknown>) => [contactId, displayName]),
        ).toEqual([
          ["c_other", "Alex Kim"],
          ["c_added", "Jordan Lee"],
          [undefined, "Guest"],
        ])
      } finally {
        contactFor.mockRestore()
      }
    })

    test("muting, the camera and getState keep the contact IDs and that people can be added", async () => {
      const contactFor = spyOn(workDirectory, "contactFor").mockImplementation((_pkg, _id, name) =>
        name ? {id: "c_other", name} : null,
      )
      try {
        // Each native answer is a raw snapshot: ACS IDs, and nothing about contacts.
        const raw = (extra: Record<string, unknown> = {}) => ({
          state: "connected", muted: false, participants: [person(COLLEAGUE, "connected", "Alex Kim")], ...extra,
        })
        await inCall({
          addTeamsUser: mock(async () => ({joined: true})),
          setMuted: mock(async (muted: boolean) => raw({muted})),
          setVideoEnabled: mock(async (videoEnabled: boolean) => raw({videoEnabled})),
          getState: mock(async () => raw()),
        })
        const kept = {canAddContact: true, participants: [{contactId: "c_other", displayName: "Alex Kim"}]}
        expect(await acsMeetingService.setMuted("com.mentra.call", true)).toMatchObject({...kept, muted: true})
        expect(await acsMeetingService.setVideoEnabled("com.mentra.call", false)).toMatchObject(kept)
        expect(await acsMeetingService.readState("com.mentra.call")).toMatchObject(kept)
      } finally {
        contactFor.mockRestore()
      }
    })

    test("reads the directory user out of an ACS ID", () => {
      expect(teamsUserObjectId(`8:orgid:${ADDED}`)).toBe(ADDED)
      expect(teamsUserObjectId(`8:gcch:${ADDED.toUpperCase()}`)).toBe(ADDED)
      for (const other of ["8:acs:guest", "8:teamsvisitor:abc", "4:+15550100", "28:orgid:x", ""]) {
        expect(teamsUserObjectId(other)).toBeNull()
      }
    })
  })

  test("admission is owner-scoped and a rejected admission leaves the call intact", async () => {
    const admitParticipant = mock(async () => {throw new Error("not allowed")})
    const native = {...fakeNative(), admitParticipant}
    setAcsMeetingNativeForTests(native)
    await expect(acsMeetingService.admitParticipant("com.mentra.call", "guest")).rejects.toThrow("does not own")
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"}, token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    await expect(acsMeetingService.admitParticipant("com.other.app", "guest")).rejects.toThrow("does not own")
    expect(admitParticipant).not.toHaveBeenCalled()
    await expect(acsMeetingService.admitParticipant("com.mentra.call", "guest")).rejects.toThrow("not allowed")
    expect(admitParticipant).toHaveBeenCalledWith("guest")
    expect(acsMeetingService.ownerPackage()).toBe("com.mentra.call")
    expect(native.leave).not.toHaveBeenCalled()
  })

  test("an admission result cannot succeed after the owning call ends", async () => {
    let finish!: () => void
    const native = {...fakeNative(), admitParticipant: () => new Promise<void>(resolve => {finish = resolve})}
    setAcsMeetingNativeForTests(native)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"}, token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    const result = acsMeetingService.admitParticipant("com.mentra.call", "guest").catch(error => error)
    await acsMeetingService.leave("com.mentra.call")
    finish()
    expect((await result).message).toBe("The meeting changed during admission")
  })





  beforeEach(() => {
    preferredMic = "glasses"
    currentMic = "glasses"
    micRanking = ["glasses"]
    glassesConnected = true
    settingsSubscribe.mockClear()
    coreSubscribe.mockClear()
    openStream.mockClear()
    abortStream.mockClear()
    writeStreamChunk.mockClear()
  })

  afterEach(async () => {
    await acsMeetingService.leave("com.mentra.call")
    setAcsMeetingNativeForTests(undefined)
    setAcsMeetingPhoneNetworkForTests(null)
  })

  test("each meeting has its own instance id, and its release is observable without affecting it", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    const released: string[] = []
    const unsubscribeThrowing = acsMeetingService.onMeetingReleased(() => {
      throw new Error("observer bug")
    })
    const unsubscribe = acsMeetingService.onMeetingReleased((id) => released.push(id))
    expect(acsMeetingService.meetingInstance()).toBeNull()
    const join = () =>
      acsMeetingService.join("com.mentra.call", {
        target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
        token: "tok",
        videoSource: {type: "whep", url: "https://example.com/whep"},
      })
    await join()
    const first = acsMeetingService.meetingInstance()
    expect(first?.ownerPackage).toBe("com.mentra.call")
    await acsMeetingService.leave("com.mentra.call")
    expect(acsMeetingService.meetingInstance()).toBeNull()
    expect(released).toEqual([first!.instanceId])
    await join()
    const second = acsMeetingService.meetingInstance()
    expect(second!.instanceId).not.toBe(first!.instanceId)
    // A remote hang-up releases through the native state path, not `leave`.
    native.emit("onState", {state: "disconnected", muted: false})
    await flush()
    expect(released).toEqual([first!.instanceId, second!.instanceId])
    unsubscribe()
    unsubscribeThrowing()
  })

  test("a failed native join releases ownership, unbinds listeners, and hangs up native", async () => {
    const native = fakeNative()
    native.join.mockImplementationOnce(async () => {
      throw new Error("ACS rejected the token")
    })
    setAcsMeetingNativeForTests(native)
    const original = console.warn
    console.warn = () => {}
    try {
      await expect(
        acsMeetingService.join("com.mentra.call", {
          target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
          token: "bad",
          videoSource: {type: "whep", url: "https://example.com/whep"},
        }),
      ).rejects.toThrow("ACS rejected the token")
    } finally {
      console.warn = original
    }
    expect(acsMeetingService.ownerPackage()).toBeNull()
    expect(native.leave).toHaveBeenCalledTimes(1)
    expect(openStream).not.toHaveBeenCalled()
    // Another miniapp is not locked out by the failed attempt.
    await acsMeetingService.join("com.other.app", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/y"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    expect(acsMeetingService.ownerPackage()).toBe("com.other.app")
    await acsMeetingService.leave("com.other.app")
  })

  test("return-audio playback failure does not reject a join that native accepted", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    openStream.mockImplementationOnce(async () => {
      throw new Error("A2DP busy")
    })
    const original = console.warn
    console.warn = () => {}
    let state: Awaited<ReturnType<typeof acsMeetingService.join>>
    try {
      state = await acsMeetingService.join("com.mentra.call", {
        target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
        token: "tok",
        videoSource: {type: "whep", url: "https://example.com/whep"},
      })
    } finally {
      console.warn = original
    }
    expect(state.state).toBe("connected")
    expect(acsMeetingService.ownerPackage()).toBe("com.mentra.call")
    expect(native.leave).not.toHaveBeenCalled()
    // The next incoming PCM chunk lazily reopens playback.
    native.emit("onIncomingPcm", {base64: "AAAA", sampleRate: 16000, channels: 1})
    await flush()
    await flush()
    expect(openStream).toHaveBeenCalledTimes(2)
    expect(writeStreamChunk).toHaveBeenCalledTimes(1)
  })

  /**
   * The whole point of the second verb: native's `leave()` queues its hang-up and agent disposal
   * and returns, so a host that awaits it and then starts the next call is racing this call's
   * teardown through the same hotspot.
   */
  test("leaveAndAwait uses the native completion signal when the build has one", async () => {
    const native = fakeNative()
    const leaveAndAwait = mock(async (_options: {timeoutMs: number}) => ({completed: true}))
    setAcsMeetingNativeForTests({...native, leaveAndAwait})
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })

    await expect(acsMeetingService.leaveAndAwait("com.mentra.call", 1234)).resolves.toEqual({completed: true})

    expect(leaveAndAwait).toHaveBeenCalledWith({timeoutMs: 1234})
    expect(native.leave).not.toHaveBeenCalled()
    expect(acsMeetingService.ownerPackage()).toBeNull()
  })

  /** An older host still has to work — it just cannot promise the cleanup finished, and says so. */
  test("leaveAndAwait falls back to leave on a native that predates it and reports the weaker guarantee", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })

    await expect(acsMeetingService.leaveAndAwait("com.mentra.call")).resolves.toEqual({
      completed: false,
      reason: "unsupported",
    })

    expect(native.leave).toHaveBeenCalledTimes(1)
  })

  /** A cleanup failure must surface, not be reported as a clean teardown the next call can trust. */
  test("leaveAndAwait propagates a native cleanup failure and still releases host state", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests({
      ...native,
      leaveAndAwait: async () => {
        throw new Error("acs_leave_timeout")
      },
    })
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })

    await expect(acsMeetingService.leaveAndAwait("com.mentra.call")).rejects.toThrow("acs_leave_timeout")

    expect(acsMeetingService.ownerPackage()).toBeNull()
  })

  test("leave unbinds native listeners so stale events do not reach the old owner", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    const seen: string[] = []
    acsMeetingService.setStateHandler((_pkg, state) => {
      seen.push(state.state)
    })
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    native.emit("onState", {state: "connected", muted: false})
    await acsMeetingService.leave("com.mentra.call")
    native.emit("onState", {state: "disconnected", muted: false})
    expect(seen).toEqual(["connected"])
    acsMeetingService.setStateHandler(() => {})
  })

  /**
   * Removing a listener does not recall an event already dispatched onto the JS queue. On the
   * SoftAP path that event is usually the previous call's `disconnected`, arriving while the
   * wearer watches the next call connect — which is why the generation is checked in the handler
   * and not only at `remove()`.
   */
  test("a state event already in flight when the next call starts does not end it", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    const seen: string[] = []
    acsMeetingService.setStateHandler((_pkg, state) => {
      seen.push(state.state)
    })
    const options = {
      target: {kind: "meeting" as const, meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep" as const, url: "https://example.com/whep"},
    }
    await acsMeetingService.join("com.mentra.call", options)
    const stale = native.handlerFor("onState")
    await acsMeetingService.leave("com.mentra.call")
    await acsMeetingService.join("com.mentra.call", options)
    native.emit("onState", {state: "connected", muted: false})

    stale?.({state: "disconnected", muted: false})

    expect(seen).not.toContain("disconnected")
    expect(acsMeetingService.getState().state).toBe("connected")
    expect(acsMeetingService.ownerPackage()).toBe("com.mentra.call")
    acsMeetingService.setStateHandler(() => {})
  })

  test("mute and video-source updates require an active owner", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    await expect(acsMeetingService.setMuted("com.mentra.call", true)).rejects.toThrow(/No active meeting/)
    await expect(acsMeetingService.updateVideoSource("com.mentra.call", "https://x/whep")).rejects.toThrow(
      /No active meeting/,
    )
    expect(native.setMuted).not.toHaveBeenCalled()
    expect(native.updateVideoSource).not.toHaveBeenCalled()
  })

  test("the camera toggle reaches native only for the owner, and older natives refuse it", async () => {
    const setVideoEnabled = mock(async (enabled: boolean) => ({
      state: "connected" as const,
      muted: false,
      videoEnabled: enabled,
    }))
    const native = {...fakeNative(), setVideoEnabled}
    setAcsMeetingNativeForTests(native)
    await expect(acsMeetingService.setVideoEnabled("com.mentra.call", false)).rejects.toThrow(/No active meeting/)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    await expect(acsMeetingService.setVideoEnabled("com.other", false)).rejects.toThrow(/does not own/)
    const state = await acsMeetingService.setVideoEnabled("com.mentra.call", false)
    expect(setVideoEnabled).toHaveBeenCalledWith(false)
    expect(state.videoEnabled).toBe(false)
    // The toggle is ACS-side only; it must not rebuild or repoint the glasses media.
    expect(native.updateVideoSource).not.toHaveBeenCalled()
    expect(native.restartVideoSource).not.toHaveBeenCalled()
    expect(native.leave).not.toHaveBeenCalled()
    await acsMeetingService.leave("com.mentra.call")

    const older = fakeNative()
    setAcsMeetingNativeForTests(older)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    await expect(acsMeetingService.setVideoEnabled("com.mentra.call", false)).rejects.toThrow(/newer Mentra App/)
    await acsMeetingService.leave("com.mentra.call")
  })

  test("a phone network change during a live meeting rebuilds the WHEP subscription once", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    const network = fakePhoneNetwork()
    setAcsMeetingPhoneNetworkForTests(network)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    expect(network.size).toBe(1)
    // NetInfo replays the current state on subscribe; that is not a change.
    network.emit({type: "wifi", isConnected: true})
    expect(native.restartVideoSource).not.toHaveBeenCalled()
    // Going offline is not worth a restart; coming back on a new network is.
    network.emit({type: "none", isConnected: false})
    expect(native.restartVideoSource).not.toHaveBeenCalled()
    network.emit({type: "cellular", isConnected: true})
    await flush()
    expect(native.restartVideoSource).toHaveBeenCalledTimes(1)
    expect(native.updateVideoSource).not.toHaveBeenCalled()
    // Flapping within the cooldown is absorbed.
    network.emit({type: "wifi", isConnected: true})
    await flush()
    expect(native.restartVideoSource).toHaveBeenCalledTimes(1)
    await acsMeetingService.leave("com.mentra.call")
    expect(network.size).toBe(0)
  })

  test("a SoftAP call does not rebuild ingest when the default route flaps onto cellular", async () => {
    // Joining the glasses hotspot is what *causes* NetInfo to report none → cellular. Rebuilding
    // the WHIP listener on that flap changes the ingest port after start_stream already went out,
    // and the glasses POST hits a tombstone (HTTP 410). A real hotspot loss comes from the glasses Wi-Fi service.
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    const network = fakePhoneNetwork()
    setAcsMeetingPhoneNetworkForTests(network)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "softap", ssid: "MentraLive_ce9cf6", passphrase: "x"},
    })
    network.emit({type: "none", isConnected: false})
    network.emit({type: "cellular", isConnected: true})
    await flush()
    expect(native.restartVideoSource).not.toHaveBeenCalled()
    expect(native.updateVideoSource).not.toHaveBeenCalled()
    await acsMeetingService.leave("com.mentra.call")
  })

  test("a native without restartVideoSource falls back to a same-URL updateVideoSource", async () => {
    const {restartVideoSource: _omitted, ...native} = fakeNative()
    setAcsMeetingNativeForTests(native)
    const network = fakePhoneNetwork()
    setAcsMeetingPhoneNetworkForTests(network)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    network.emit({type: "wifi", isConnected: true})
    network.emit({type: "cellular", isConnected: true})
    await flush()
    expect(native.updateVideoSource).toHaveBeenCalledWith("https://example.com/whep")
  })

  test("native mediaSource health is carried on the meeting state", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    native.emit("onState", {
      state: "connected",
      muted: false,
      mediaSource: "failed",
      mediaSourceReason: "No host ICE candidate on the glasses hotspot",
    })
    expect(acsMeetingService.getState().mediaSource).toBe("failed")
    expect(acsMeetingService.getState().mediaSourceReason).toBe("No host ICE candidate on the glasses hotspot")
    native.emit("onState", {state: "connected", muted: false, mediaSource: "bogus"})
    expect(acsMeetingService.getState().mediaSource).toBeUndefined()
    expect(acsMeetingService.getState().mediaSourceReason).toBeUndefined()
  })

  test("the call microphone follows ACS_CALL_MIC and ignores preferred_mic", () => {
    for (const mic of ["glasses", "phone", "bluetooth", "auto", ""]) {
      preferredMic = mic
      expect(resolveAcsAudioSource()).toEqual({source: ACS_CALL_MIC, reason: "explicit"})
    }
  })

  test("join passes ACS_CALL_MIC, opens 16 kHz mono playback, and does not watch stores", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    preferredMic = "glasses"
    const state = await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    expect(native.join).toHaveBeenCalledWith(expect.objectContaining({audioSource: ACS_CALL_MIC}))
    expect(state.audioSource).toBe(ACS_CALL_MIC)
    expect(state.audioSourceReason).toBe("explicit")
    expect(openStream).toHaveBeenCalledTimes(1)
    expect(openStream.mock.calls[0]?.[0]).toMatchObject({sampleRate: 16000, channels: 1, stopOtherAudio: true})
    expect(settingsSubscribe).not.toHaveBeenCalled()
    expect(coreSubscribe).not.toHaveBeenCalled()
    expect(native.setAudioSource).not.toHaveBeenCalled()
  })

  test("incoming PCM is written in order to the open stream", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    native.emit("onIncomingPcm", {base64: "AAAA", sampleRate: 16000, channels: 1})
    native.emit("onIncomingPcm", {base64: "BBBB", sampleRate: 16000, channels: 1})
    await flush()
    await flush()
    expect(writeStreamChunk.mock.calls.map((call) => call[1])).toEqual(["AAAA", "BBBB"])
    expect(openStream).toHaveBeenCalledTimes(1)
  })

  test("a different incoming PCM format reopens the player instead of playing at the wrong rate", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    native.emit("onIncomingPcm", {base64: "AAAA", sampleRate: 48000, channels: 1})
    await flush()
    await flush()
    expect(abortStream).toHaveBeenCalledTimes(1)
    expect(openStream).toHaveBeenCalledTimes(2)
    expect(openStream.mock.calls[1]?.[0]).toMatchObject({sampleRate: 48000, channels: 1})
    expect(writeStreamChunk).toHaveBeenCalledTimes(1)
  })

  test("unsupported incoming PCM formats are dropped, never played", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    const original = console.warn
    console.warn = () => {}
    try {
      native.emit("onIncomingPcm", {base64: "AAAA", sampleRate: 44100, channels: 2})
      await flush()
      await flush()
    } finally {
      console.warn = original
    }
    expect(writeStreamChunk).not.toHaveBeenCalled()
    expect(openStream).toHaveBeenCalledTimes(1)
  })

  test("native participants are parsed into the meeting state", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    native.emit("onState", {
      state: "connected",
      muted: false,
      audioSource: "glasses",
      activeStream: "virtual",
      audioSafety: "safe",
      participants: [
        {id: "8:orgid:abc", displayName: "Israelov", state: "connected", isMuted: false, isSpeaking: true},
        {id: "8:orgid:def", displayName: "", state: "weird", isMuted: true},
        {id: "", displayName: "dropped"},
        "garbage",
      ],
    })
    expect(acsMeetingService.getState().participants).toEqual([
      {id: "8:orgid:abc", displayName: "Israelov", state: "connected", isMuted: false, isSpeaking: true},
      {id: "8:orgid:def", displayName: null, state: "idle", isMuted: true, isSpeaking: false},
    ])
    expect(parseMeetingParticipants(undefined)).toBeUndefined()
    expect(parseMeetingParticipants([])).toEqual([])
  })

  test("join forwards optional outgoing video to native", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    const video = {width: 960, height: 540, fps: 30, maxBitrateBps: 1_500_000}
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
      video,
    })
    expect(native.join).toHaveBeenCalledWith(expect.objectContaining({video}))
  })

  test("parseAcsOutgoingVideo accepts documented 16:9 sizes and rejects 540×960 and 854×480", () => {
    for (const fps of [15, 24, 30]) {
      expect(parseAcsOutgoingVideo({width: 858, height: 480, fps, maxBitrateBps: 1_000_000})).toEqual({
        width: 858,
        height: 480,
        fps,
        maxBitrateBps: 1_000_000,
      })
    }
    expect(parseAcsOutgoingVideo({width: 1280, height: 720, fps: 15, maxBitrateBps: 2_500_000})).toEqual({
      width: 1280,
      height: 720,
      fps: 15,
      maxBitrateBps: 2_500_000,
    })
    expect(parseAcsOutgoingVideo({width: 960, height: 540, fps: 30, maxBitrateBps: 1_500_000})).toEqual({
      width: 960,
      height: 540,
      fps: 30,
      maxBitrateBps: 1_500_000,
    })
    expect(() => parseAcsOutgoingVideo({width: 540, height: 960, fps: 30, maxBitrateBps: 1_500_000})).toThrow(
      /unsupported ACS video 540x960/,
    )
    expect(() => parseAcsOutgoingVideo({width: 854, height: 480, fps: 15, maxBitrateBps: 1_500_000})).toThrow(
      /unsupported ACS video 854x480/,
    )
  })

  test("a second join on a reused session re-resolves the audioSource and reopens playback", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    await acsMeetingService.leave("com.mentra.call")
    expect(abortStream).toHaveBeenCalledTimes(1)
    preferredMic = "phone"
    const state = await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })
    expect(native.join.mock.calls[1]?.[0]).toMatchObject({audioSource: ACS_CALL_MIC})
    expect(state.audioSource).toBe(ACS_CALL_MIC)
    expect(state.audioSourceReason).toBe("explicit")
    expect(openStream).toHaveBeenCalledTimes(2)
  })

  test("audioSafety unsafe is logged and does not end the meeting", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    const errors: unknown[][] = []
    const original = console.error
    console.error = (...args: unknown[]) => {
      errors.push(args)
    }
    try {
      await acsMeetingService.join("com.mentra.call", {
        target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
        token: "tok",
        videoSource: {type: "whep", url: "https://example.com/whep"},
      })
      native.emit("onState", {
        state: "connected",
        muted: false,
        audioSource: "glasses",
        activeStream: "none",
        audioSafety: "unsafe",
      })
    } finally {
      console.error = original
    }
    expect(acsMeetingService.getState()).toMatchObject({
      state: "connected",
      audioSafety: "unsafe",
    })
    expect(acsMeetingService.ownerPackage()).toBe("com.mentra.call")
    expect(native.leave).not.toHaveBeenCalled()
    expect(errors.some((args) => String(args[0]).includes("audio-unsafe"))).toBe(true)
  })

  test("a SoftAP join sends the union and no WHEP URL", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)

    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "softap"},
    })

    const options = native.join.mock.calls[0][0]
    expect(options.videoSource).toEqual({type: "softap"})
    // An empty legacy whepUrl is deliberate: a native that predates the union must fail its own
    // required-field check rather than subscribe to nothing and time out much later.
    expect(options.whepUrl).toBe("")
    await acsMeetingService.leave("com.mentra.call")
  })

  test("captureStill runs card, local upload, still and live without touching the publisher", async () => {
    const holds: string[] = []
    const native = {
      ...fakeNative(),
      holdOutgoingVideo: mock(async (kind: string) => {
        holds.push(kind)
      }),
      prepareGlassesStill: mock(async () => {}),
      awaitGlassesStill: mock(async () => ({bytes: 1_186_932, shownAt: 11})),
      cancelGlassesStill: mock(async () => {}),
    }
    const uploadPhoto = mock(async () => ({state: "success"}))
    const previousAddListener = bluetoothSdk.addListener
    bluetoothSdk.uploadPhoto = uploadPhoto
    bluetoothSdk.addListener = () => ({remove: () => {}})
    setAcsMeetingNativeForTests(native)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "softap"},
    })
    // A join clears any overlay a previous call left, which is itself a `live` hold.
    await new Promise((resolve) => setTimeout(resolve, 0))
    holds.length = 0

    const result = await acsMeetingService.captureStill("com.mentra.call", {durationMs: 0})

    expect(result).toMatchObject({ok: true, bytes: 1_186_932})
    expect(holds).toEqual(["card", "live"])
    const [request] = uploadPhoto.mock.calls[0] as unknown as [Record<string, unknown>]
    expect(request).toMatchObject({
      requestId: result.requestId,
      size: "max",
      transferMethod: "ble",
      streamPhoto: true,
      save: false,
      compress: "none",
      webhookUrl: null,
    })
    expect(native.updateVideoSource).not.toHaveBeenCalled()
    expect(native.restartVideoSource).not.toHaveBeenCalled()
    await acsMeetingService.leave("com.mentra.call")
    bluetoothSdk.addListener = previousAddListener
  })

  test("captureStill is unsupported on a native without the local still endpoint", async () => {
    const native = {...fakeNative(), holdOutgoingVideo: mock(async () => {})}
    setAcsMeetingNativeForTests(native)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "softap"},
    })

    native.holdOutgoingVideo.mockClear()

    expect(acsMeetingService.stillCaptureSupported()).toBe(false)
    await expect(acsMeetingService.captureStill("com.mentra.call", {durationMs: 0})).rejects.toMatchObject({
      reason: "unsupported",
    })
    expect(native.holdOutgoingVideo).not.toHaveBeenCalled()
    await acsMeetingService.leave("com.mentra.call")
  })

  test("updateVideoSource is refused during a SoftAP call instead of silently doing nothing", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "softap"},
    })

    await expect(acsMeetingService.updateVideoSource("com.mentra.call", "https://example.com/whep")).rejects.toThrow(
      "SoftAP",
    )
    expect(native.updateVideoSource).not.toHaveBeenCalled()
    await acsMeetingService.leave("com.mentra.call")
  })

  test("a default-network change does not rebuild a SoftAP feed", async () => {
    // SoftAP media is bound to the scoped hotspot. Joining that hotspot is what makes NetInfo
    // flap `none → cellular`, and rebuilding the WHIP listener on that flap changes the ingest
    // port after the glasses already have the old URL. A real hotspot loss comes from the glasses Wi-Fi service.
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    let emit: ((state: {type: string; isConnected: boolean | null}) => void) | null = null
    setAcsMeetingPhoneNetworkForTests({
      addEventListener: (listener) => {
        emit = listener
        return () => {}
      },
    })
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "softap"},
    })

    emit!({type: "wifi", isConnected: true})
    emit!({type: "cellular", isConnected: true})
    await flush()

    expect(native.restartVideoSource).not.toHaveBeenCalled()
    await acsMeetingService.leave("com.mentra.call")
  })

  test("a WHEP join still sends the legacy whepUrl alongside the union", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)

    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "whep", url: "https://example.com/whep"},
    })

    const options = native.join.mock.calls[0][0]
    expect(options.whepUrl).toBe("https://example.com/whep")
    expect(options.videoSource).toEqual({type: "whep", url: "https://example.com/whep"})
    await acsMeetingService.leave("com.mentra.call")
  })
})

/**
 * The wearer's voice over BLE LC3 instead of the glasses' published WebRTC audio track.
 *
 * Two failures dominate this path and neither is visible from a state field: the phone microphone
 * opening alongside the glasses one (the room joins the meeting), and the call being heard twice
 * because the glasses kept publishing audio as well. Both are decided by *when* the transport is
 * chosen and *whether* the claims are released, so these tests assert on the calls, not the state.
 */
describe("glasses LC3 microphone uplink", () => {
  const pushOutgoingPcm = mock((_b64: string, _rate: number, _channels: number) => {})
  const setMicSourcePin = mock(async (_source: string | null) => {})
  let micListeners: Map<string, (event: Record<string, unknown>) => void>
  let previousSdk: {addListener: unknown; setMicSourcePin: unknown}

  type MicFrame = {pcm?: ArrayBuffer; sampleRate?: number; source?: string}

  const emitMic = (frame: MicFrame) => micListeners.get("mic_pcm")?.(frame as Record<string, unknown>)
  const pcm = (byte: number) => new Uint8Array([byte, byte, byte, byte]).buffer

  function lc3Native() {
    return {...fakeNative(), pushOutgoingPcm}
  }

  async function joinedOnSoftap(native: ReturnType<typeof lc3Native>) {
    setAcsMeetingNativeForTests(native)
    return acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "softap"},
      // The host resolves this from MicSessionManager before it calls join.
      glassesSession: true,
    })
  }

  beforeEach(() => {
    setSoftapBleLc3UplinkForTests(true)
    micListeners = new Map()
    pushOutgoingPcm.mockClear()
    setMicSourcePin.mockClear()
    previousSdk = {addListener: bluetoothSdk.addListener, setMicSourcePin: bluetoothSdk.setMicSourcePin}
    bluetoothSdk.setMicSourcePin = setMicSourcePin
    bluetoothSdk.addListener = (event: string, listener: (payload: Record<string, unknown>) => void) => {
      micListeners.set(event, listener)
      return {remove: () => micListeners.delete(event)}
    }
  })

  afterEach(async () => {
    await acsMeetingService.leave("com.mentra.call")
    micSessionManager.releaseAll()
    setAcsMeetingNativeForTests(undefined)
    setSoftapBleLc3UplinkForTests(null)
    bluetoothSdk.addListener = previousSdk.addListener
    bluetoothSdk.setMicSourcePin = previousSdk.setMicSourcePin
  })

  test("the gate needs a mic pin, SoftAP, the glasses mic, a native that can take PCM, and a session", () => {
    const softap = {type: "softap"} as const
    const supported = {
      videoSource: softap,
      audioSource: "glasses" as const,
      hasPushOutgoingPcm: true,
      hasMicSourcePin: true,
      glassesSession: true,
    }
    expect(glassesLc3UplinkSupported(supported)).toBe(true)
    // Without the mic pin nothing promises the phone microphone stays shut.
    expect(glassesLc3UplinkSupported({...supported, hasMicSourcePin: false})).toBe(false)
    // WHEP audio arrives already mixed into the subscribed track; there is nothing to turn off.
    expect(glassesLc3UplinkSupported({...supported, videoSource: {type: "whep", url: "https://x/whep"}})).toBe(false)
    expect(glassesLc3UplinkSupported({...supported, audioSource: "phone"})).toBe(false)
    // An older Mentra App keeps the audio track it has always used rather than joining mute.
    expect(glassesLc3UplinkSupported({...supported, hasPushOutgoingPcm: false})).toBe(false)
    // Nobody leased the microphone, so nothing has pinned it or claimed raw PCM to read.
    expect(glassesLc3UplinkSupported({...supported, glassesSession: false})).toBe(false)
  })

  test("a SoftAP join takes a voice_call lease rather than configuring the mic itself", async () => {
    const native = lc3Native()
    const state = await joinedOnSoftap(native)

    expect(state.micTransport).toBe("ble-lc3")
    expect(acsMeetingService.glassesLc3UplinkActive()).toBe(true)
    expect(micListeners.has("mic_pcm")).toBe(true)
    expect(native.join).toHaveBeenCalledWith(expect.objectContaining({audioDelayMs: SOFTAP_LC3_AUDIO_DELAY_MS}))
    // Reading the mic with no session can leave the call on a user VAD opt-in, and the GX8002
    // then gates the wearer out whenever it disagrees. The sink names the use case and nothing
    // else: micPolicy still decides what voice_call costs the hardware.
    expect(micSessionManager.hasGlassesSession("engine:acs-uplink")).toBe(true)
  })

  test("a join without a microphone session keeps the published audio track", async () => {
    const native = lc3Native()
    setAcsMeetingNativeForTests(native)

    const state = await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "softap"},
    })

    expect(state.micTransport).toBe("whip")
    expect(acsMeetingService.glassesLc3UplinkActive()).toBe(false)
    expect(micListeners.has("mic_pcm")).toBe(false)
  })

  test("a host that cannot take PCM keeps the published audio track", async () => {
    const {pushOutgoingPcm: _absent, ...native} = lc3Native()
    setAcsMeetingNativeForTests(native)

    const state = await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "softap"},
      glassesSession: true,
    })

    expect(state.micTransport).toBe("whip")
    expect(acsMeetingService.glassesLc3UplinkActive()).toBe(false)
    expect(setMicSourcePin).not.toHaveBeenCalled()
    expect(micListeners.has("mic_pcm")).toBe(false)
    expect(native.join.mock.calls[0]?.[0]).not.toHaveProperty("audioDelayMs")
  })

  /**
   * These percentages are what a threshold change gets argued from, so they have to separate the
   * two cases that look identical in a recording: Barrier holding back speaker leak, and Barrier
   * holding back the wearer.
   */
  test("the stop summary separates gating the far end from gating the wearer", async () => {
    await joinedOnSoftap(lc3Native())
    const emitRms = micListeners.get("mic_rms")!
    // Four samples: two with the speaker up (one gated), two quiet (one gated).
    emitRms({rms: 900, gateOpen: false, speakerElevated: true})
    emitRms({rms: 4000, gateOpen: true, speakerElevated: true})
    emitRms({rms: 300, gateOpen: false, speakerElevated: false})
    emitRms({rms: 2200, gateOpen: true, speakerElevated: false})

    const lines: unknown[][] = []
    const original = console.log
    console.log = (...args: unknown[]) => void lines.push(args)
    try {
      await acsMeetingService.leave("com.mentra.call")
    } finally {
      console.log = original
    }

    const stop = lines.find((line) => line[0] === "[AcsMeeting] phase=glasses-mic-uplink-stop")
    expect(stop?.[1]).toEqual(
      expect.objectContaining({
        gateSamples: 4,
        gateClosedPct: 50,
        speakerElevatedPct: 50,
        // Half the quiet samples were gated: that is the wearer being cut, not leak suppression.
        gateClosedQuietPct: 50,
        gateRmsMax: 4000,
      }),
    )
  })

  test("leaving a call releases its own lease and nothing else", async () => {
    // The miniapp's lease outlives the sink on purpose: it releases after leave, so dropping it
    // here would hand the still-subscribed call phone frames and report the wearer's mic as gone.
    await joinedOnSoftap(lc3Native())
    const miniapp = micSessionManager.acquire({
      owner: "com.mentra.call",
      source: "glasses",
      useCase: "voice_call",
    })

    await acsMeetingService.leave("com.mentra.call")

    expect(micSessionManager.hasGlassesSession("engine:acs-uplink")).toBe(false)
    expect(micSessionManager.hasGlassesSession("com.mentra.call")).toBe(true)
    miniapp.release()
  })

  /**
   * Hermes has no Node `Buffer`. A live SoftAP call selected `ble-lc3` and then threw
   * `Property 'Buffer' doesn't exist` on every frame, so Teams heard a minute of silence
   * while the glasses mic was running at ~100 events/s.
   */
  test("pcmToBase64 does not need Node Buffer and matches its encoding", () => {
    const bytes = new Uint8Array(320).fill(0x20)
    const expected = Buffer.from(bytes).toString("base64")
    const saved = (globalThis as {Buffer?: unknown}).Buffer
    try {
      // @ts-expect-error — simulate the phone
      delete (globalThis as {Buffer?: unknown}).Buffer
      expect(pcmToBase64(bytes.buffer)).toBe(expected)
    } finally {
      if (saved) (globalThis as {Buffer?: unknown}).Buffer = saved
    }
  })

  test("glasses frames reach native as base64 at their own sample rate", async () => {
    const native = lc3Native()
    await joinedOnSoftap(native)

    emitMic({pcm: pcm(0x01), sampleRate: 16000, source: "glasses"})
    emitMic({pcm: pcm(0x02), sampleRate: 16000, source: "glasses"})

    expect(pushOutgoingPcm).toHaveBeenCalledTimes(2)
    expect(pushOutgoingPcm.mock.calls[0]).toEqual([Buffer.from([1, 1, 1, 1]).toString("base64"), 16000, 1])
    expect(pushOutgoingPcm.mock.calls[1]?.[0]).toBe(Buffer.from([2, 2, 2, 2]).toString("base64"))
  })

  /**
   * The bridge hands `mic_pcm.pcm` over as a Uint8Array on Hermes, not an ArrayBuffer. The
   * encoder has to take both or a live call pushes garbage while the unit tests (which build
   * ArrayBuffers) stay green.
   */
  test("a Uint8Array frame is forwarded byte-for-byte", async () => {
    await joinedOnSoftap(lc3Native())

    emitMic({pcm: new Uint8Array([9, 9, 9, 9]) as unknown as ArrayBuffer, sampleRate: 16000, source: "glasses"})

    expect(pushOutgoingPcm).toHaveBeenCalledTimes(1)
    expect(pushOutgoingPcm.mock.calls[0]?.[0]).toBe(Buffer.from([9, 9, 9, 9]).toString("base64"))
  })

  /**
   * Frame rate alone was what fooled the last soak: 20 Hz of the noise floor and 20 Hz of speech
   * log identically. The health line has to carry level. This drives the log window by faking
   * the clock, since the interval is 5 s.
   */
  test("the uplink health line reports the PCM level of the window", async () => {
    await joinedOnSoftap(lc3Native())
    const loud = new Uint8Array(4)
    new DataView(loud.buffer).setInt16(0, 3000, true)
    new DataView(loud.buffer).setInt16(2, -1000, true)
    const realNow = Date.now
    const logs: unknown[] = []
    const realLog = console.log
    console.log = (...args: unknown[]) => {
      if (args[0] === "[AcsMeeting] phase=glasses-mic-uplink") logs.push(args[1])
    }
    try {
      emitMic({pcm: loud.buffer, sampleRate: 16000, source: "glasses"})
      // Cross the 5 s log interval on the next frame.
      const t0 = realNow()
      Date.now = () => t0 + 6000
      emitMic({pcm: pcm(0x00), sampleRate: 16000, source: "glasses"})
    } finally {
      Date.now = realNow
      console.log = realLog
    }

    expect(logs).toHaveLength(1)
    // (3000 + 1000 + 0 + 0) / 4 samples
    expect(logs[0]).toMatchObject({meanAbs: 1000, peak: 3000, frames: 2})
    expect(acsMeetingService.lastGlassesMicLevel()).toEqual({meanAbs: 1000, peak: 3000})
  })

  /**
   * The pin makes this unreachable in normal operation, which is why it is worth a test: if the SDK
   * ever moves the microphone under a live call, the wrong answer is to carry on. That would put
   * the room the wearer is standing in onto a Teams call that still reports "glasses".
   */
  test("a frame from another microphone is dropped, never forwarded", async () => {
    await joinedOnSoftap(lc3Native())
    const original = console.error
    console.error = () => {}
    try {
      emitMic({pcm: pcm(0x03), sampleRate: 16000, source: "phone"})
    } finally {
      console.error = original
    }

    expect(pushOutgoingPcm).not.toHaveBeenCalled()
  })

  test("a pinned mic that stops delivering is reported rather than replaced by the phone", async () => {
    const native = lc3Native()
    await joinedOnSoftap(native)
    const seen: string[] = []
    acsMeetingService.setStateHandler((_pkg, state) => seen.push(String(state.error)))
    const original = console.error
    console.error = () => {}
    try {
      // Inside the grace window a stray frame is not yet a failure: the glasses mic may still be
      // opening. Past it, with no glasses frame since, the call has no wearer audio at all.
      emitMic({pcm: pcm(0x04), source: "phone"})
      expect(acsMeetingService.getState().micTransport).toBe("ble-lc3")
      await new Promise((resolve) => setTimeout(resolve, 1_100))
      emitMic({pcm: pcm(0x04), source: "phone"})
    } finally {
      console.error = original
      acsMeetingService.setStateHandler(() => {})
    }

    expect(acsMeetingService.getState().micTransport).toBe("none")
    expect(seen).toContain(GLASSES_MIC_UNAVAILABLE)
    expect(pushOutgoingPcm).not.toHaveBeenCalled()
  })

  /**
   * A pinned mic that goes away sends nothing at all, so no stray frame ever trips the check
   * above. The SDK reports it instead, and the call says so at once: no grace, no phone fallback.
   */
  test("the SDK reporting the pinned mic unavailable marks the call without wearer audio", async () => {
    const native = lc3Native()
    await joinedOnSoftap(native)
    emitMic({pcm: pcm(0x05), sampleRate: 16000, source: "glasses"})
    const original = console.error
    console.error = () => {}
    try {
      micListeners.get("mic_health")?.({type: "mic_health", reason: "sequence_gap"})
      expect(acsMeetingService.getState().micTransport).toBe("ble-lc3")
      micListeners.get("mic_health")?.({type: "mic_health", reason: "pinned-source-unavailable"})
    } finally {
      console.error = original
    }

    expect(acsMeetingService.getState().micTransport).toBe("none")
    expect(acsMeetingService.getState().error).toBe(GLASSES_MIC_UNAVAILABLE)
  })

  test("leave drops the listener, and late frames go nowhere", async () => {
    const native = lc3Native()
    await joinedOnSoftap(native)
    const listener = micListeners.get("mic_pcm")!

    await acsMeetingService.leave("com.mentra.call")

    expect(micListeners.has("mic_pcm")).toBe(false)
    expect(acsMeetingService.glassesLc3UplinkActive()).toBe(false)
    // A frame already queued on the JS thread when the call ended still runs; the generation check
    // is what stops it reaching a native session that has left the meeting.
    listener({pcm: pcm(0x05), sampleRate: 16000, source: "glasses"})
    expect(pushOutgoingPcm).not.toHaveBeenCalled()
  })

  /**
   * A remote hang-up never goes through `leave`. Without dropping the subscription on the terminal
   * native state, this call keeps reading a microphone whose owner is about to release it — and
   * the frames that arrive after the unpin are what `GLASSES_MIC_UNAVAILABLE` is built from.
   */
  test("a remote hang-up drops the listener before the owner releases", async () => {
    const native = lc3Native()
    await joinedOnSoftap(native)

    native.emit("onState", {state: "disconnected", muted: false})
    await flush()

    expect(micListeners.has("mic_pcm")).toBe(false)
    expect(acsMeetingService.glassesLc3UplinkActive()).toBe(false)
  })

  test("a terminal error drops the listener and keeps the reason on the state", async () => {
    const native = lc3Native()
    await joinedOnSoftap(native)

    native.emit("onState", {state: "error", muted: false, error: "ACS_TOKEN_EXPIRED"})
    await flush()

    expect(micListeners.has("mic_pcm")).toBe(false)
  })

  test("a second terminal state is a no-op rather than a second teardown", async () => {
    // Two `disconnected` events for one call are ordinary.
    const native = lc3Native()
    await joinedOnSoftap(native)

    native.emit("onState", {state: "disconnected", muted: false})
    native.emit("onState", {state: "disconnected", muted: false})
    await flush()

    expect(micListeners.has("mic_pcm")).toBe(false)
  })

  /** End can fail and still have left this device; the subscription has to go either way. */
  test("a rejected endForEveryone still drops the microphone subscription", async () => {
    const native = {
      ...lc3Native(),
      endForEveryone: mock(async () => {
        throw new Error("ACS refused the hang-up")
      }),
    }
    await joinedOnSoftap(native)

    await expect(acsMeetingService.endForEveryone("com.mentra.call")).rejects.toThrow("refused")

    expect(micListeners.has("mic_pcm")).toBe(false)
    expect(acsMeetingService.ownerPackage()).toBeNull()
  })

  test("a miniapp stopping drops the subscription through leaveIfOwner", async () => {
    const native = lc3Native()
    await joinedOnSoftap(native)

    // Another miniapp stopping must not touch this call.
    await acsMeetingService.leaveIfOwner("com.other.app")
    expect(micListeners.has("mic_pcm")).toBe(true)

    await acsMeetingService.leaveIfOwner("com.mentra.call")
    expect(micListeners.has("mic_pcm")).toBe(false)
  })

  test("a leave during the ACS join cancels it and leaves no microphone claim behind", async () => {
    const native = lc3Native()
    let releaseJoin: (() => void) | null = null
    native.join.mockImplementationOnce(async (options: NativeJoin) => {
      await new Promise<void>((resolve) => {
        releaseJoin = resolve
      })
      return {
        state: "connected" as const,
        muted: false,
        provider: "acs-teams" as const,
        audioSource: options.audioSource,
        activeStream: "virtual" as const,
        audioSafety: "safe" as const,
      }
    })
    setAcsMeetingNativeForTests(native)
    const original = console.warn
    console.warn = () => {}
    try {
      const joining = acsMeetingService.join("com.mentra.call", {
        target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
        token: "tok",
        videoSource: {type: "softap"},
      })
      await flush()
      await acsMeetingService.leave("com.mentra.call")
      releaseJoin!()

      await expect(joining).rejects.toThrow("cancelled")
    } finally {
      console.warn = original
    }

    // Nothing above knows about this call, so hanging it up here is the only thing that takes the
    // device out of the Teams roster — and the uplink must never have started.
    expect(native.leave).toHaveBeenCalled()
    expect(micListeners.has("mic_pcm")).toBe(false)
    expect(pushOutgoingPcm).not.toHaveBeenCalled()
    expect(acsMeetingService.ownerPackage()).toBeNull()
  })

  test("a rejoin resubscribes and forwards on the new generation", async () => {
    const native = lc3Native()
    await joinedOnSoftap(native)
    const stale = micListeners.get("mic_pcm")!
    await acsMeetingService.leave("com.mentra.call")

    const state = await joinedOnSoftap(native)

    expect(state.micTransport).toBe("ble-lc3")
    // The previous call's listener was removed; only the current one forwards.
    stale({pcm: pcm(0x06), sampleRate: 16000, source: "glasses"})
    emitMic({pcm: pcm(0x07), sampleRate: 16000, source: "glasses"})
    expect(pushOutgoingPcm).toHaveBeenCalledTimes(1)
    expect(pushOutgoingPcm.mock.calls[0]?.[0]).toBe(Buffer.from([7, 7, 7, 7]).toString("base64"))
  })

  test("mute does not change the transport", async () => {
    const native = lc3Native()
    await joinedOnSoftap(native)

    const state = await acsMeetingService.setMuted("com.mentra.call", true)

    // Mute is an ACS-side gate; the glasses microphone stays open and the uplink keeps reading it.
    expect(state.micTransport).toBe("ble-lc3")
    emitMic({pcm: pcm(0x08), sampleRate: 16000, source: "glasses"})
    expect(pushOutgoingPcm).toHaveBeenCalledTimes(1)
  })

  test("a subscribe failure downgrades the call instead of failing it", async () => {
    bluetoothSdk.addListener = () => {
      throw new Error("BLE SDK is not ready")
    }
    const native = lc3Native()
    const original = console.error
    console.error = () => {}
    let state: Awaited<ReturnType<typeof acsMeetingService.join>>
    try {
      state = await joinedOnSoftap(native)
    } finally {
      console.error = original
    }

    // Connected, and honest about it: the miniapp learns from the join itself that nobody can
    // hear the wearer, instead of discovering it when someone asks them to repeat themselves.
    expect(state.state).toBe("connected")
    expect(state.micTransport).toBe("none")
    expect(state.error).toBe(GLASSES_MIC_UNAVAILABLE)
    expect(acsMeetingService.getState().micTransport).toBe("none")
    expect(acsMeetingService.ownerPackage()).toBe("com.mentra.call")
    expect(native.leave).not.toHaveBeenCalled()
  })
})

/**
 * Production SoftAP ships BLE LC3 — with the *default* gate, not the test seam. The suite above
 * turns the seam on explicitly; this one proves nobody has to. A build that quietly flips the
 * constant back is a build whose SoftAP calls open the glasses SoC microphone again.
 */
describe("SoftAP microphone transport (production default)", () => {
  let previousSdk: {addListener: unknown; setMicSourcePin: unknown}

  beforeEach(() => {
    previousSdk = {addListener: bluetoothSdk.addListener, setMicSourcePin: bluetoothSdk.setMicSourcePin}
    bluetoothSdk.setMicSourcePin = mock(async (_source: string | null) => {})
    bluetoothSdk.addListener = () => ({remove: () => {}})
  })

  afterEach(async () => {
    await acsMeetingService.leave("com.mentra.call")
    setAcsMeetingNativeForTests(undefined)
    setSoftapBleLc3UplinkForTests(null)
    bluetoothSdk.addListener = previousSdk.addListener
    bluetoothSdk.setMicSourcePin = previousSdk.setMicSourcePin
  })

  test("ships BLE LC3 on SoftAP without any test seam", async () => {
    setSoftapBleLc3UplinkForTests(null)
    const supported = {
      videoSource: {type: "softap"} as const,
      audioSource: "glasses" as const,
      hasPushOutgoingPcm: true,
      hasMicSourcePin: true,
      glassesSession: true,
    }
    expect(glassesLc3UplinkSupported(supported)).toBe(true)

    const native = {...fakeNative(), pushOutgoingPcm: mock(() => {})}
    setAcsMeetingNativeForTests(native)
    const state = await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "softap"},
      glassesSession: true,
    })

    expect(state.micTransport).toBe("ble-lc3")
    expect(acsMeetingService.glassesLc3UplinkActive()).toBe(true)
  })

  // The gate is a capability check, not a platform one: an iPhone whose natives pin the mic and
  // take pushed PCM gets the same uplink as Android.
  test("an iPhone with the mic pin and pushOutgoingPcm takes BLE LC3 too", async () => {
    setSoftapBleLc3UplinkForTests(null)
    const os = reactNative.Platform.OS
    reactNative.Platform.OS = "ios"
    try {
      const native = {...fakeNative(), pushOutgoingPcm: mock(() => true)}
      setAcsMeetingNativeForTests(native)
      const state = await acsMeetingService.join("com.mentra.call", {
        target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
        token: "tok",
        videoSource: {type: "softap"},
        glassesSession: true,
      })
      expect(state.micTransport).toBe("ble-lc3")
    } finally {
      reactNative.Platform.OS = os
    }
  })

  test("the seam can still turn it off for a soak comparison", () => {
    setSoftapBleLc3UplinkForTests(false)
    expect(
      glassesLc3UplinkSupported({
        videoSource: {type: "softap"},
        audioSource: "glasses",
        hasPushOutgoingPcm: true,
        hasMicSourcePin: true,
        glassesSession: true,
      }),
    ).toBe(false)
  })
})

describe("parseAcsVideoSource", () => {
  test("accepts both transports and trims the WHEP URL", () => {
    expect(parseAcsVideoSource({type: "whep", url: " https://example.com/whep "})).toEqual({
      type: "whep",
      url: "https://example.com/whep",
    })
    expect(parseAcsVideoSource({type: "softap"})).toEqual({type: "softap"})
    expect(parseAcsVideoSource({type: "softap", ssid: "MentraLive-1", passphrase: "pw"})).toEqual({
      type: "softap",
      ssid: "MentraLive-1",
      passphrase: "pw",
    })
  })

  test("rejects an unknown transport rather than defaulting to WHEP", () => {
    // Defaulting here is how a miniapp asking for SoftAP quietly gets a Cloudflare call.
    expect(() => parseAcsVideoSource({type: "direct"})).toThrow("unsupported videoSource.type")
  })

  test("rejects a missing or malformed source", () => {
    for (const input of [undefined, null, "whep", 7, {}, {type: "whep"}, {type: "whep", url: " "}]) {
      expect(() => parseAcsVideoSource(input)).toThrow()
    }
  })

  test("rejects half a SoftAP credential pair", () => {
    expect(() => parseAcsVideoSource({type: "softap", ssid: "MentraLive-1"})).toThrow("together")
    expect(() => parseAcsVideoSource({type: "softap", passphrase: "pw"})).toThrow("together")
  })
})

describe("SoftAP agent preparation", () => {
  afterEach(() => {
    setAcsMeetingNativeForTests(undefined)
  })





  test("prepareAgent signs in before SoftAP when the native method exists", async () => {
    const prepareAgent = mock(async () => ({state: "connecting" as const, muted: false}))
    const native = {...fakeNative(), prepareAgent}
    setAcsMeetingNativeForTests(native)

    await acsMeetingService.prepareAgent({token: "tok", displayName: "Mentra Call"})
    expect(prepareAgent).toHaveBeenCalledWith({token: "tok", displayName: "Mentra Call"})
  })

  test("a sign-in in flight is shared with the join's, and a leave forgets it", async () => {
    const prepareAgent = mock(async () => ({state: "connecting" as const, muted: false}))
    const native = {...fakeNative(), prepareAgent}
    setAcsMeetingNativeForTests(native)

    await Promise.all([
      acsMeetingService.prepareAgent({token: "shared-tok", displayName: "Mentra Call"}),
      acsMeetingService.prepareAgent({token: "shared-tok", displayName: "Mentra Call"}),
    ])
    expect(prepareAgent).toHaveBeenCalledTimes(1)
    await acsMeetingService.discardPreparedAgent()
    expect(native.leave).toHaveBeenCalledTimes(1)
    await acsMeetingService.prepareAgent({token: "shared-tok", displayName: "Mentra Call"})
    expect(prepareAgent).toHaveBeenCalledTimes(2)
  })

  test("prepareAgent is a no-op on a host that predates it", async () => {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)

    await expect(acsMeetingService.prepareAgent({token: "tok"})).resolves.toBeUndefined()
  })

  test("iOS defers agent creation until join after the hotspot handoff", async () => {
    const prepareAgent = mock(async () => ({state: "connecting" as const, muted: false}))
    const native = {...fakeNative(), prepareAgent}
    setAcsMeetingNativeForTests(native)
    const os = reactNative.Platform.OS
    reactNative.Platform.OS = "ios"
    try {
      await acsMeetingService.prepareAgent({token: "tok", displayName: "Mentra Call"})
      expect(prepareAgent).not.toHaveBeenCalled()
      expect(native.join).not.toHaveBeenCalled()
    } finally {
      reactNative.Platform.OS = os
    }
  })

})

/**
 * Mid-call hotspot loss, and the false positive that goes with it.
 *
 * Android reports the scoped network going away whether we walked out of range or asked for it to
 * go away, so the honest signal depends entirely on intent: a loss is only a failure while the call
 * is still supposed to be running.
 */
describe("waitForFirstFrame", () => {
  afterEach(async () => {
    await acsMeetingService.leave("com.mentra.call")
    setAcsMeetingNativeForTests(undefined)
  })

  async function joinedNative() {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "softap"},
    })
    return native
  }

  test("resolves when the phone receives a glasses frame", async () => {
    const native = await joinedNative()
    const waiting = acsMeetingService.waitForFirstFrame(1_000)

    native.emit("onState", {state: "connected", muted: false, mediaSource: "live"})

    await expect(waiting).resolves.toBeUndefined()
  })

  test("local video readiness does not imply Teams admission", async () => {
    const native = await joinedNative()
    const waiting = acsMeetingService.waitForFirstFrame(1_000)
    native.emit("onState", {state: "connecting", muted: false, mediaSource: "live"})

    await expect(waiting).resolves.toBeUndefined()
    expect(acsMeetingService.getState().state).toBe("connecting")
  })

  test("preserves the final ACS disconnect code for incident reports", async () => {
    const native = await joinedNative()
    native.emit("onState", {
      state: "disconnected",
      muted: false,
      endReason_code: 403,
      endReason_subcode: 12345,
    })
    expect(acsMeetingService.getState().callEndReason).toEqual({code: 403, subcode: 12345})
    expect(acsMeetingService.getState().endReason).toEqual({code: 403, subcode: 12345})
    // The disconnect retires this native generation. Its trailing idle must not erase the
    // diagnostic reason before the host finishes teardown.
    native.emit("onState", {state: "idle", muted: false})
    expect(acsMeetingService.getState().callEndReason).toEqual({code: 403, subcode: 12345})
    await acsMeetingService.leave("com.mentra.call")
    expect(acsMeetingService.getState().callEndReason).toBeUndefined()
    expect(acsMeetingService.getState().endReason).toBeUndefined()
  })

  test("rejects when the feed fails rather than waiting out the timeout", async () => {
    const native = await joinedNative()
    const waiting = acsMeetingService.waitForFirstFrame(60_000)

    native.emit("onState", {state: "connected", muted: false, mediaSource: "failed"})

    await expect(waiting).rejects.toThrow("failed")
  })

  test("a connecting feed is not a first frame", async () => {
    // An ACS join says nothing about video. Treating `connecting` as success is what reports a
    // black call as live.
    const native = await joinedNative()
    let settled = false
    const waiting = acsMeetingService.waitForFirstFrame(60_000).then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )

    native.emit("onState", {state: "connected", muted: false, mediaSource: "connecting"})
    await flush()
    expect(settled).toBe(false)

    native.emit("onState", {state: "connected", muted: false, mediaSource: "live"})
    await waiting
    expect(settled).toBe(true)
  })

  test("a call Teams already ended rejects with its end code, not as missing video", async () => {
    const native = await joinedNative()
    native.emit("onState", {state: "error", muted: false, endReason_code: 496, endReason_subcode: 4023})

    await expect(acsMeetingService.waitForFirstFrame(60_000)).rejects.toThrow("Teams ended the call")
  })

  test("rejects on timeout naming the wait in seconds", async () => {
    await joinedNative()

    await expect(acsMeetingService.waitForFirstFrame(10)).rejects.toThrow("within")
  })

  test("a leave mid-wait rejects the waiter instead of stranding it", async () => {
    // Without this, a user leaving during the join would leave the orchestrator parked for the full
    // first-frame timeout before it could unwind.
    await joinedNative()
    const waiting = acsMeetingService.waitForFirstFrame(60_000)

    await acsMeetingService.leave("com.mentra.call")

    await expect(waiting).rejects.toThrow("ended")
  })

  test("a feed already live resolves without waiting for another event", async () => {
    const native = await joinedNative()
    native.emit("onState", {state: "connected", muted: false, mediaSource: "live"})

    await expect(acsMeetingService.waitForFirstFrame(0)).resolves.toBeUndefined()
  })

  test("invalidateDecodedMedia forces a wait for a new frame", async () => {
    const native = await joinedNative()
    native.emit("onState", {state: "connected", muted: false, mediaSource: "live"})
    acsMeetingService.invalidateDecodedMedia()

    let settled = false
    const waiting = acsMeetingService.waitForFirstFrame(60_000).then(() => {
      settled = true
    })
    await flush()
    expect(settled).toBe(false)
    native.emit("onState", {state: "connected", muted: false, mediaSource: "live"})
    await waiting
    expect(settled).toBe(true)
  })

  test("fresh waits even when the last verdict was live", async () => {
    const native = await joinedNative()
    native.emit("onState", {state: "connected", muted: false, mediaSource: "live"})
    acsMeetingService.invalidateDecodedMedia()
    let settled = false
    const waiting = acsMeetingService.waitForFirstFrame(60_000, {fresh: true}).then(() => {
      settled = true
    })
    await flush()
    expect(settled).toBe(false)
    native.emit("onState", {state: "connected", muted: false, mediaSource: "live"})
    await waiting
    expect(settled).toBe(true)
  })

  test("fresh accepts a frame that arrived after rebind, before the wait started", async () => {
    const native = await joinedNative()
    native.emit("onState", {state: "connected", muted: false, mediaSource: "live"})
    acsMeetingService.invalidateDecodedMedia()
    native.emit("onState", {state: "connected", muted: false, mediaSource: "live"})

    await expect(acsMeetingService.waitForFirstFrame(10, {fresh: true})).resolves.toBeUndefined()
  })
})

describe("waitUntilMediaLive", () => {
  afterEach(async () => {
    await acsMeetingService.leave("com.mentra.call")
    setAcsMeetingNativeForTests(undefined)
  })

  async function joinedNative() {
    const native = fakeNative()
    setAcsMeetingNativeForTests(native)
    await acsMeetingService.join("com.mentra.call", {
      target: {kind: "meeting", meetingUrl: "https://teams.microsoft.com/l/meetup-join/x"},
      token: "tok",
      videoSource: {type: "softap"},
    })
    return native
  }

  test("a standing failed feed does not abort the wait the way join does", async () => {
    const native = await joinedNative()
    native.emit("onState", {state: "connected", muted: false, mediaSource: "failed"})
    const waiting = acsMeetingService.waitUntilMediaLive(60_000)
    native.emit("onState", {state: "connected", muted: false, mediaSource: "failed"})
    native.emit("onState", {state: "connected", muted: false, mediaSource: "live"})
    await expect(waiting).resolves.toBe(true)
  })

  test("times out false when ingest never returns", async () => {
    const native = await joinedNative()
    native.emit("onState", {state: "connected", muted: false, mediaSource: "failed"})
    await expect(acsMeetingService.waitUntilMediaLive(10)).resolves.toBe(false)
  })

  test("a leave mid-wait resolves false instead of stranding the republish loop", async () => {
    await joinedNative()
    const waiting = acsMeetingService.waitUntilMediaLive(60_000)
    await acsMeetingService.leave("com.mentra.call")
    await expect(waiting).resolves.toBe(false)
  })
})

describe("unansweredReason", () => {
  test("reads the code with its subcode", () => {
    expect(unansweredReason(487, 10004)).toBe("no-answer")
    expect(unansweredReason(487, 10024)).toBe("declined")
    expect(unansweredReason(408, 10057)).toBe("unavailable")
    expect(unansweredReason(408, 4506)).toBe("no-answer")
  })

  test("a caller's cancel, a normal end and an unknown code are no reason", () => {
    expect(unansweredReason(487, 0)).toBeUndefined()
    expect(unansweredReason(0, 0)).toBeUndefined()
    expect(unansweredReason(500, 10000)).toBeUndefined()
    expect(unansweredReason(undefined, undefined)).toBeUndefined()
  })
})
