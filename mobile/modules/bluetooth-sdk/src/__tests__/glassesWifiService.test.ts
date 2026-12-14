import {afterEach, beforeEach, describe, expect, jest, test} from "@jest/globals"

type Status = {state: "enabled" | "disabled"; ssid?: string; password?: string; localIp?: string}
type Answer = Status | Error | {code: string}
type Connection = {state: string; fullyBooted: boolean}

// The glasses and the phone's native join, faked. Jest hoists the mocks, so they share `mockState`.
const ENABLED: Status = {state: "enabled", ssid: "MentraLive_abc123", password: "pw", localIp: "192.168.43.1"}
const mockState = {
  // The glasses: each hotspot command takes the next scripted answer, else the requested state.
  commands: [] as boolean[],
  script: [] as Answer[],
  hotspotListeners: new Set<(event: {state: string}) => void>(),
  // The BLE link: connected and ready unless a test says otherwise.
  connection: {state: "connected", fullyBooted: true} as Connection,
  statusListeners: new Set<(changed: {connection?: Connection}) => void>(),
  // The phone's one native join.
  wifiDirect: false,
  // The phone's own Wi-Fi.
  phoneWifi: true,
  // The phone's own internet before the join, and whether the OS brings it back after.
  internetBefore: true,
  internetAfter: true,
  internetWaits: 0,
  // The Nearby devices permission, and how often the link asked for it.
  permission: true,
  permissionAsks: 0,
  directJoins: 0,
  directJoinError: null as Error | null,
  joins: 0,
  joinAnswers: [] as Array<string | Error | Promise<string>>,
  joinedSsids: [] as string[],
  // Runs on each leave, e.g. to stop a join still waiting.
  onLeave: null as (() => void) | null,
  disconnects: 0,
  lostListeners: new Set<(reason?: string) => void>(),
  // The link's wait after its last release ([RELEASE_LINGER_MS]); a test ends it with `lingerOut`.
  lingers: [] as Array<() => void>,
}

jest.mock("../_private/BluetoothSdkModule", () => ({
  __esModule: true,
  default: {
    setHotspotState: async (enabled: boolean) => {
      mockState.commands.push(enabled)
      const answer = mockState.script.shift()
      if (answer instanceof Error) throw answer
      if (answer && "code" in answer) throw Object.assign(new Error("session changed"), {code: answer.code})
      return answer ?? (enabled ? ENABLED : {state: "disabled"})
    },
    addListener: (_event: string, listener: (event: {state: string}) => void) => {
      mockState.hotspotListeners.add(listener)
      return {remove: () => mockState.hotspotListeners.delete(listener)}
    },
    onGlassesStatus: (listener: (changed: {connection?: Connection}) => void) => {
      mockState.statusListeners.add(listener)
      return () => mockState.statusListeners.delete(listener)
    },
    getGlassesStatus: async () => ({connection: mockState.connection}),
  },
}))

// Waits run at once: they are about order here, not time.
jest.mock("../glasses-wifi/native", () => ({
  joinHotspot: async (ssid: string) => {
    mockState.joins++
    mockState.joinedSsids.push(ssid)
    const answer = mockState.joinAnswers.shift() ?? "192.168.43.20"
    if (answer instanceof Error) throw answer
    return answer
  },
  chooseLink: async () => ({kind: mockState.wifiDirect ? "wifi_direct" : "hotspot", reason: "test"}),
  phoneWifiEnabled: async () => mockState.phoneWifi,
  phoneHasInternet: async () => (mockState.joins + mockState.directJoins === 0 ? mockState.internetBefore : false),
  awaitPhoneInternet: async () => {
    mockState.internetWaits++
    return mockState.internetAfter
  },
  ensureWifiPermission: async () => {
    mockState.permissionAsks++
    return mockState.permission
  },
  joinWifiDirect: async () => {
    mockState.directJoins++
    if (mockState.directJoinError) throw mockState.directJoinError
    return {ssid: "DIRECT-ML-abcd", localAddress: "192.168.43.50", gateway: "192.168.43.1"}
  },
  leave: async () => {
    mockState.disconnects++
    mockState.onLeave?.()
  },
  onLost: (listener: (reason?: string) => void) => {
    mockState.lostListeners.add(listener)
    return () => mockState.lostListeners.delete(listener)
  },
  delay: (ms: number) =>
    new Promise<void>((resolve) => {
      if (ms === 5_000) mockState.lingers.push(resolve)
      else setTimeout(resolve, 0)
    }),
}))

const setLink = (state: string, fullyBooted = state === "connected") => {
  mockState.connection = {state, fullyBooted}
  mockState.statusListeners.forEach((listener) => listener({connection: mockState.connection}))
}
/** The glasses restart or leave: Bluetooth drops and the phone leaves their network. */
const glassesGone = () => {
  setLink("disconnected")
  mockState.lostListeners.forEach((listener) => listener("the phone left the glasses network"))
}
const hotspotReport = (state: string) => mockState.hotspotListeners.forEach((listener) => listener({state}))

let now = 1_000_000
const realNow = Date.now

const {
  GlassesWifiError,
  glassesWifiUp,
  holdGlassesWifi,
  holdGlassesWifiIfUp,
  onGlassesWifiUp,
  onWifiDirectJoinFailure,
  LATE_ENABLE_WINDOW_MS,
  RELEASE_LINGER_MS,
  RESTORE_DEADLINE_MS,
} = jest.requireActual<typeof import("../glasses-wifi/service")>("../glasses-wifi/service")

const settle = async () => {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
}
/** The wait after the last release runs out; the link goes down if nobody held it meanwhile. */
const lingerOut = async () => {
  await settle()
  mockState.lingers.splice(0).forEach((resolve) => resolve())
  await settle()
}

beforeEach(() => {
  Object.assign(mockState, {
    script: [],
    joins: 0,
    directJoins: 0,
    directJoinError: null,
    wifiDirect: false,
    phoneWifi: true,
    internetBefore: true,
    internetAfter: true,
    internetWaits: 0,
    permission: true,
    permissionAsks: 0,
    joinAnswers: [],
    joinedSsids: [],
    onLeave: null,
    disconnects: 0,
    connection: {state: "connected", fullyBooted: true},
  })
  mockState.commands.length = 0
  now = 1_000_000
  Date.now = () => now
})
afterEach(async () => {
  // A link still waiting out its last release would be up for the next test.
  await lingerOut()
  Date.now = realNow
})

describe("one shared link", () => {
  test("the first holder brings the link up, the second shares it, and the last release takes it down", async () => {
    const gallery = await holdGlassesWifi({consumer: "gallery"})
    expect(gallery.binding).toEqual({
      ssid: "MentraLive_abc123",
      password: "pw",
      gateway: "192.168.43.1",
      phoneIpv4: "192.168.43.20",
      frequency: undefined,
    })
    const call = await holdGlassesWifi({consumer: "call"})
    expect(call.binding.phoneIpv4).toBe("192.168.43.20")
    expect(mockState.commands).toEqual([true])
    expect(mockState.joins).toBe(1)

    await gallery.release()

    await lingerOut()
    expect(mockState.commands).toEqual([true])
    await call.release()
    await lingerOut()
    await call.release()
    await lingerOut()
    expect(mockState.commands).toEqual([true, false])
    expect(mockState.disconnects).toBe(1)
  })

  test("a holder arriving while the link comes up waits for the same join", async () => {
    let finish!: (address: string) => void
    mockState.joinAnswers = [new Promise<string>((resolve) => (finish = resolve))]
    const first = holdGlassesWifi({consumer: "ota"})
    const second = holdGlassesWifi({consumer: "relay"})
    await settle()
    finish("192.168.43.30")
    const [a, b] = await Promise.all([first, second])
    expect(a.binding.phoneIpv4).toBe("192.168.43.30")
    expect(b.binding.phoneIpv4).toBe("192.168.43.30")
    expect(mockState.joins).toBe(1)
    await a.release()
    await lingerOut()
    await b.release()
    await lingerOut()
  })

  test("a hold that fails gives the link back", async () => {
    mockState.joinAnswers = [Object.assign(new Error("denied"), {code: "SOFTAP_PERMISSION_DENIED"})]
    const error = await holdGlassesWifi({consumer: "gallery"}).catch((e) => e)
    expect(error).toBeInstanceOf(GlassesWifiError)
    expect(error.stage).toBe("join")
    expect(error.code).toBe("SOFTAP_PERMISSION_DENIED")
    await settle()
    expect(mockState.commands).toEqual([true, false])
  })

  test("a glasses hotspot that will not start fails at the enable stage", async () => {
    mockState.script = [{state: "disabled"}, {state: "disabled"}, {state: "disabled"}]
    const error = await holdGlassesWifi({consumer: "gallery"}).catch((e) => e)
    expect(error).toBeInstanceOf(GlassesWifiError)
    expect(error.stage).toBe("enable")
    expect(mockState.joins).toBe(0)
  })
})

describe("the phone's own internet", () => {
  test("a join that took it completes once the OS brings it back", async () => {
    const hold = await holdGlassesWifi({consumer: "call"})
    expect(mockState.internetWaits).toBe(1)
    await hold.release()
  })

  test("a join that never had it does not wait", async () => {
    mockState.internetBefore = false
    const hold = await holdGlassesWifi({consumer: "gallery"})
    expect(mockState.internetWaits).toBe(0)
    await hold.release()
  })

  test("the link is held when it doesn't come back: holders without internet needs go on", async () => {
    mockState.internetAfter = false
    const hold = await holdGlassesWifi({consumer: "gallery"})
    expect(hold.binding.ssid).toBe("MentraLive_abc123")
    await hold.release()
  })
})

describe("bringing the link up", () => {
  test("an unanswered enable is asked again, never turned off", async () => {
    mockState.script = [new Error("Request timed out waiting for glasses response.")]
    const hold = await holdGlassesWifi({consumer: "call"})
    expect(mockState.commands).toEqual([true, true])
    await hold.release()
    await lingerOut()
  })

  test("an enable answered 'disabled' is turned off and started once more", async () => {
    mockState.script = [{state: "disabled"}]
    const hold = await holdGlassesWifi({consumer: "call"})
    expect(mockState.commands).toEqual([true, false, true])
    await hold.release()
    await lingerOut()
  })

  test("a command a restarting ASG dropped is re-sent once", async () => {
    mockState.script = [{code: "wifi_session_restarted"}]
    const hold = await holdGlassesWifi({consumer: "call"})
    expect(mockState.commands).toEqual([true, true])
    await hold.release()
    await lingerOut()
  })

  test("an Unavailable join cycles the glasses hotspot and mockState.joins again", async () => {
    mockState.joinAnswers = [Object.assign(new Error("SSID not in scan"), {code: "SOFTAP_UNAVAILABLE"})]
    const hold = await holdGlassesWifi({consumer: "call"})
    expect(mockState.commands).toEqual([true, false, true])
    expect(mockState.joins).toBe(2)
    await hold.release()
    await lingerOut()
  })

  test("a join still waiting when the glasses restart their hotspot under a new name joins the new one", async () => {
    // Mentra Live 2 restarts an AP nobody joined with a new random name; the keep-alive's answer shows it.
    const RENAMED: Status = {state: "enabled", ssid: "AndroidShare_1314", password: "pw2", localIp: "192.168.43.1"}
    let stop: (error: Error) => void = () => {}
    mockState.joinAnswers = [new Promise<string>((_resolve, reject) => (stop = reject))]
    mockState.onLeave = () => stop(new Error("join cancelled"))
    mockState.script = [ENABLED, RENAMED]
    const hold = await holdGlassesWifi({consumer: "hotspot-ota"})
    expect(mockState.joinedSsids).toEqual(["MentraLive_abc123", "AndroidShare_1314"])
    expect(hold.binding).toMatchObject({ssid: "AndroidShare_1314", password: "pw2", phoneIpv4: "192.168.43.20"})
    expect(mockState.disconnects).toBe(1)
    await hold.release()
    await lingerOut()
  })

  test("a keep-alive reporting the same hotspot leaves the waiting join alone", async () => {
    let land: (address: string) => void = () => {}
    mockState.joinAnswers = [new Promise<string>((resolve) => (land = resolve))]
    const holding = holdGlassesWifi({consumer: "hotspot-ota"})
    await settle()
    expect(mockState.commands.length).toBeGreaterThan(1)
    land("192.168.43.30")
    const hold = await holding
    expect(mockState.joinedSsids).toEqual(["MentraLive_abc123"])
    expect(mockState.disconnects).toBe(0)
    expect(hold.binding.phoneIpv4).toBe("192.168.43.30")
    await hold.release()
    await lingerOut()
  })

  test("other join failures are not retried", async () => {
    mockState.joinAnswers = [new Error("VPN")]
    await expect(holdGlassesWifi({consumer: "call"})).rejects.toThrow("VPN")
    expect(mockState.joins).toBe(1)
  })

  test("the first holder's explanation runs before the join, and an abort gives the hold back", async () => {
    const order: string[] = []
    const controller = new AbortController()
    const holding = holdGlassesWifi({
      consumer: "gallery",
      signal: controller.signal,
      beforeJoin: async (ssid) => {
        order.push(`explain ${ssid}`)
        controller.abort()
      },
    })
    await expect(holding).rejects.toThrow("cancelled")
    expect(order).toEqual(["explain MentraLive_abc123"])
    await settle()
    expect(mockState.commands.at(-1)).toBe(false)
  })
})

describe("cancelling a hold", () => {
  test("a hold cancelled before the join settles at once and never starts the join", async () => {
    let answer!: (status: Status) => void
    mockState.script = [new Promise<Status>((resolve) => (answer = resolve)) as unknown as Status]
    const controller = new AbortController()
    const holding = holdGlassesWifi({consumer: "relay", signal: controller.signal})
    await settle()
    controller.abort()
    await expect(holding).rejects.toThrow("cancelled")
    answer(ENABLED)
    await settle()
    expect(mockState.joins).toBe(0)
    expect(mockState.commands.at(-1)).toBe(false)
  })
})

describe("the first holder's explanation", () => {
  test("cancelling while it waits releases the link at once", async () => {
    const controller = new AbortController()
    const holding = holdGlassesWifi({
      consumer: "gallery",
      signal: controller.signal,
      beforeJoin: () => new Promise<void>(() => {}),
    })
    await settle()
    controller.abort()
    await expect(holding).rejects.toThrow("cancelled")
    await settle()
    expect(mockState.joins).toBe(0)
    expect(mockState.commands).toEqual([true, false])
    const next = await holdGlassesWifi({consumer: "ota"})
    await next.release()
    await lingerOut()
  })

  test("cancelling it leaves another holder's join going", async () => {
    const controller = new AbortController()
    let acknowledge!: () => void
    const gallery = holdGlassesWifi({
      consumer: "gallery",
      signal: controller.signal,
      beforeJoin: () =>
        new Promise<void>((_, reject) => {
          acknowledge = () => reject(new Error("Gallery sync aborted"))
        }),
    }).catch((error: Error) => error)
    await settle()
    const call = holdGlassesWifi({consumer: "call"})
    controller.abort()
    acknowledge()
    expect(await gallery).toBeInstanceOf(Error)
    const held = await call
    expect(held.binding.phoneIpv4).toBe("192.168.43.20")
    await held.release()
    await lingerOut()
  })
})

describe("losing and restoring the link", () => {
  test("whoever listens hears the link go up, down when lost, up when restored, and down when released", async () => {
    const heard: boolean[] = []
    const stop = onGlassesWifiUp((up) => heard.push(up))
    const hold = await holdGlassesWifi({consumer: "app fast link"})
    expect(glassesWifiUp()).toBe(true)
    glassesGone()
    setLink("connected", true)
    await settle()
    await hold.release()
    await lingerOut()
    stop()
    expect(heard).toEqual([true, false, true, false])
    expect(glassesWifiUp()).toBe(false)
  })

  test("Bluetooth dropping while a held link carries traffic is no loss: holders hear nothing and the link stays", async () => {
    const hold = await holdGlassesWifi({consumer: "ota"})
    const events: string[] = []
    hold.onChange((event) => events.push(event.type))
    const transfer = hold.ready()
    // The BES restarts after its update: Bluetooth goes, the Wi-Fi link does not.
    setLink("disconnected")
    await settle()
    expect(events).toEqual([])
    expect(glassesWifiUp()).toBe(true)
    expect(mockState.disconnects).toBe(0)
    expect(await transfer).toEqual(hold.binding)
    setLink("connected", true)
    await settle()
    expect(events).toEqual([])
    expect(mockState.joins).toBe(1)
    await hold.release()
    await lingerOut()
  })

  test("a join still waiting when Bluetooth drops is ended: it can't finish without the glasses", async () => {
    let fail: (error: Error) => void = () => {}
    mockState.joinAnswers = [new Promise<string>((_, reject) => (fail = reject))]
    mockState.onLeave = () => fail(new Error("join stopped"))
    const holding = holdGlassesWifi({consumer: "gallery"})
    await settle()
    setLink("disconnected")
    await expect(holding).rejects.toThrow("join stopped")
    expect(glassesWifiUp()).toBe(false)
  })

  test("a link released while Bluetooth is away still goes down", async () => {
    const hold = await holdGlassesWifi({consumer: "gallery"})
    setLink("disconnected")
    await hold.release()
    await lingerOut()
    expect(glassesWifiUp()).toBe(false)
    expect(mockState.disconnects).toBe(1)
  })

  test("glasses that restart are asked again once ready, and holders hear lost then restored", async () => {
    const hold = await holdGlassesWifi({consumer: "ota"})
    const events: string[] = []
    hold.onChange((event) =>
      events.push(event.type === "restored" ? `restored ${event.binding.phoneIpv4}` : event.type),
    )
    mockState.joinAnswers = ["192.168.43.40"]

    glassesGone()
    expect(events).toEqual(["lost"])
    setLink("connected", false)
    await settle()
    expect(mockState.commands).toEqual([true])
    setLink("connected", true)
    await settle()
    expect(events).toEqual(["lost", "restored 192.168.43.40"])
    expect(hold.binding.phoneIpv4).toBe("192.168.43.40")
    expect(await hold.ready()).toEqual(hold.binding)
    await hold.release()
    await lingerOut()
  })

  test("the phone leaving the network is a loss, and the link comes back while the glasses stay", async () => {
    const hold = await holdGlassesWifi({consumer: "gallery"})
    const events: string[] = []
    hold.onChange((event) => events.push(event.type))
    const ready = hold.ready()
    mockState.lostListeners.forEach((listener) => listener())
    await settle()
    expect(events).toEqual(["lost", "restored"])
    await ready
    expect(mockState.joins).toBe(2)
    await hold.release()
    await lingerOut()
  })

  test("glasses that stop answering on a joined link are a loss with that reason, and the link comes back", async () => {
    mockState.wifiDirect = true
    const hold = await holdGlassesWifi({consumer: "miniapp com.mentra.docs"})
    const events: string[] = []
    hold.onChange((event) => events.push(event.type === "lost" ? `lost: ${event.reason}` : event.type))
    mockState.lostListeners.forEach((listener) => listener("the glasses stopped answering on the link"))
    await settle()
    expect(events).toEqual(["lost: the glasses stopped answering on the link", "restored"])
    expect(mockState.directJoins).toBe(2)
    await hold.release()
    await lingerOut()
  })

  test("glasses that turn their hotspot off are a loss", async () => {
    const hold = await holdGlassesWifi({consumer: "call"})
    const events: string[] = []
    hold.onChange((event) => events.push(event.type))
    hotspotReport("disabled")
    await settle()
    expect(events).toEqual(["lost", "restored"])
    await hold.release()
    await lingerOut()
  })

  test("glasses that do not come back in time end the link", async () => {
    const hold = await holdGlassesWifi({consumer: "relay"})
    const events: string[] = []
    hold.onChange((event) => events.push(event.type))
    glassesGone()
    const ready = hold.ready().catch((error: Error) => error.message)
    now += RESTORE_DEADLINE_MS + 1
    setLink("connected", true)
    await settle()
    expect(events).toEqual(["lost", "ended"])
    expect(await ready).toBe("the glasses did not bring the link back")
    await hold.release()
    await lingerOut()
  })

  test("glasses that stay away end the link at the deadline, and ready() then rejects", async () => {
    const hold = await holdGlassesWifi({consumer: "gallery"})
    const events: string[] = []
    hold.onChange((event) => events.push(event.type))
    glassesGone()
    now += RESTORE_DEADLINE_MS + 1
    await settle()
    expect(events).toEqual(["lost", "ended"])
    await expect(hold.ready()).rejects.toThrow("did not bring the link back")
    await hold.release()
    await lingerOut()
  })

  test("a released link is not restored", async () => {
    const hold = await holdGlassesWifi({consumer: "gallery"})
    glassesGone()
    await hold.release()
    await lingerOut()
    setLink("connected", true)
    await settle()
    expect(mockState.joins).toBe(1)
  })
})

describe("a late hotspot", () => {
  test("an enabled report soon after the last release is turned off; later ones are left alone", async () => {
    const hold = await holdGlassesWifi({consumer: "gallery"})
    hotspotReport("enabled")
    expect(mockState.commands).toEqual([true])
    await hold.release()
    await lingerOut()
    mockState.commands.length = 0
    hotspotReport("enabled")
    await settle()
    expect(mockState.commands).toEqual([false])
    now += LATE_ENABLE_WINDOW_MS
    hotspotReport("enabled")
    await settle()
    expect(mockState.commands).toEqual([false])
  })
})

describe("the Wi-Fi Direct link", () => {
  test("glasses and a phone that can hold a group get it instead of the hotspot, and its release sends no hotspot command", async () => {
    mockState.wifiDirect = true
    const gallery = await holdGlassesWifi({consumer: "gallery"})
    expect(gallery.binding).toEqual({
      ssid: "DIRECT-ML-abcd",
      password: "",
      gateway: "192.168.43.1",
      phoneIpv4: "192.168.43.50",
    })
    expect(mockState.commands).toEqual([])
    expect(mockState.joins).toBe(0)
    await gallery.release()
    await lingerOut()
    expect(mockState.commands).toEqual([])
    expect(mockState.disconnects).toBe(1)
  })

  test("a failed join is heard once, with who held the link, before the holder's hold rejects with it", async () => {
    mockState.wifiDirect = true
    mockState.directJoinError = Object.assign(new Error("wifi_direct_join_timeout"), {code: "wifi_direct_join_timeout"})
    const heard: Array<{code?: string; consumers: string[]}> = []
    const stop = onWifiDirectJoinFailure(({error, consumers}) => heard.push({code: error.code, consumers}))
    const failure = holdGlassesWifi({consumer: "hotspot-ota"}).catch((error) => error)
    expect(await failure).toBeInstanceOf(GlassesWifiError)
    expect(heard).toEqual([{code: "wifi_direct_join_timeout", consumers: ["hotspot-ota"]}])
    stop()
  })

  test("the link asks for the Nearby devices permission itself; refused, it joins nothing", async () => {
    mockState.wifiDirect = true
    mockState.permission = false
    await expect(holdGlassesWifi({consumer: "miniapp com.acme.docs"})).rejects.toMatchObject({
      code: "WIFI_PERMISSION_DENIED",
    })
    expect(mockState.permissionAsks).toBe(1)
    expect(mockState.directJoins + mockState.joins).toBe(0)
    mockState.permission = true
    const hold = await holdGlassesWifi({consumer: "miniapp com.acme.docs"})
    expect(mockState.directJoins).toBe(1)
    await hold.release()
    await lingerOut()
  })

  test("a hotspot-off report does not end a Wi-Fi Direct link: starting the group stops the hotspot", async () => {
    mockState.wifiDirect = true
    const hold = await holdGlassesWifi({consumer: "ota"})
    const events: string[] = []
    hold.onChange((event) => events.push(event.type))
    hotspotReport("disabled")
    await settle()
    expect(events).toEqual([])
    await hold.release()
    await lingerOut()
  })

  test("the radio is chosen again when the link comes back", async () => {
    mockState.wifiDirect = true
    const hold = await holdGlassesWifi({consumer: "ota"})
    mockState.wifiDirect = false
    glassesGone()
    setLink("connected", true)
    await settle()
    expect(mockState.directJoins).toBe(1)
    expect(mockState.joins).toBe(1)
    expect(hold.binding.ssid).toBe("MentraLive_abc123")
    await hold.release()
    await lingerOut()
  })
})

describe("the phone's Wi-Fi off", () => {
  test("a hold fails at once, as a join with Wi-Fi off does, and asks the glasses for nothing", async () => {
    mockState.phoneWifi = false
    await expect(holdGlassesWifi({consumer: "gallery"})).rejects.toMatchObject({
      stage: "join",
      code: "SOFTAP_WIFI_DISABLED",
    })
    await settle()
    expect(mockState.commands).toEqual([])
    expect(mockState.joins + mockState.directJoins).toBe(0)
  })

  test("a link lost to it is not asked for through the glasses' hotspot, and comes back over Wi-Fi Direct once it is on", async () => {
    mockState.wifiDirect = true
    const hold = await holdGlassesWifi({consumer: "miniapp com.mentra.docs"})
    const events: string[] = []
    hold.onChange((event) => events.push(event.type))
    // Turning the phone's Wi-Fi off drops the group, and Wi-Fi Direct needs it on.
    mockState.phoneWifi = false
    mockState.wifiDirect = false
    mockState.lostListeners.forEach((listener) => listener())
    await settle()
    await lingerOut() // the retry 5 s later finds it still off
    expect(events).toEqual(["lost"])
    expect(mockState.commands).toEqual([])
    mockState.phoneWifi = true
    mockState.wifiDirect = true
    await lingerOut()
    expect(events).toEqual(["lost", "restored"])
    expect(mockState.directJoins).toBe(2)
    expect(mockState.commands).toEqual([])
    await hold.release()
    await lingerOut()
  })
})

describe("the wait after the last release", () => {
  test("the mock's wait is the service's", () => {
    expect(RELEASE_LINGER_MS).toBe(5_000)
  })

  test("a hold during the wait takes the link as it is, and the link goes down after the last holder's wait", async () => {
    const camera = await holdGlassesWifi({consumer: "miniapp camera"})
    await camera.release()
    await settle()
    // Up for the wait: no command, no leave.
    expect(glassesWifiUp()).toBe(true)
    expect(mockState.commands).toEqual([true])
    expect(mockState.disconnects).toBe(0)

    // The miniapp restarted and opened its camera again: the same link, with no new join.
    const again = await holdGlassesWifi({consumer: "miniapp camera"})
    expect(again.binding.ssid).toBe("MentraLive_abc123")
    expect(mockState.joins).toBe(1)
    // The first wait ending changes nothing while someone holds the link.
    await lingerOut()
    expect(glassesWifiUp()).toBe(true)
    expect(mockState.commands).toEqual([true])

    await again.release()
    await settle()
    expect(mockState.commands).toEqual([true])
    await lingerOut()
    expect(glassesWifiUp()).toBe(false)
    expect(mockState.commands).toEqual([true, false])
    expect(mockState.disconnects).toBe(1)
  })

  test("a link lost during the wait goes down at once, and the next hold brings it up again", async () => {
    const hold = await holdGlassesWifi({consumer: "gallery"})
    await hold.release()
    await settle()
    mockState.lostListeners.forEach((listener) => listener())
    await settle()
    expect(glassesWifiUp()).toBe(false)
    expect(mockState.commands).toEqual([true, false])

    const next = await holdGlassesWifi({consumer: "gallery"})
    expect(mockState.joins).toBe(2)
    await next.release()
    await lingerOut()
  })

  test("a fetch that only rides an up link can join it during the wait", async () => {
    const camera = await holdGlassesWifi({consumer: "miniapp camera"})
    await camera.release()
    await settle()
    const fetch = await holdGlassesWifiIfUp("photo fetch")
    expect(fetch?.binding.ssid).toBe("MentraLive_abc123")
    await fetch!.release()
    await lingerOut()
    expect(await holdGlassesWifiIfUp("photo fetch")).toBeNull()
  })

  test("the glasses reporting their hotspot enabled during the wait is not a late enable", async () => {
    const hold = await holdGlassesWifi({consumer: "gallery"})
    await hold.release()
    await settle()
    hotspotReport("enabled")
    await settle()
    expect(mockState.commands).toEqual([true])
    await lingerOut()
    expect(mockState.commands).toEqual([true, false])
  })
})
