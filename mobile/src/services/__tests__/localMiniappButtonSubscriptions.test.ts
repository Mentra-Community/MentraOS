/* eslint-disable no-restricted-imports, import/first */
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import {MiniappRequestType, MiniappStreamType} from "@mentra/miniapp"

jest.mock("react-native-share", () => ({__esModule: true, default: {open: jest.fn()}}))
jest.unmock("../../../modules/engine/src/services/LocalMiniappRuntime")

import localMiniappRuntime from "../../../modules/engine/src/services/LocalMiniappRuntime"

describe("LocalMiniappRuntime button subscriptions", () => {
  const packageName = "com.example.button-subscriber"

  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(async () => {
    try {
      localMiniappRuntime.unregisterApp(packageName)
      // Unregistering releases microphone requirements through a debounced write.
      // Finish that teardown before Jest disposes this test's environment.
      await jest.runOnlyPendingTimersAsync()
    } finally {
      jest.useRealTimers()
    }
  })

  it("publishes active subscription changes independently of app running state", () => {
    const changes: string[][] = []
    localMiniappRuntime.registerApp(packageName, jest.fn())
    const unsubscribe = localMiniappRuntime.onButtonPressSubscribersChanged((subscribers) => changes.push(subscribers))
    expect(localMiniappRuntime.getButtonPressSubscribers()).toEqual([])

    expect(localMiniappRuntime.subscribe(packageName, [MiniappStreamType.BUTTON_PRESS])).toEqual({ok: true})
    expect(localMiniappRuntime.getButtonPressSubscribers()).toEqual([packageName])
    expect(localMiniappRuntime.getDiagnosticSnapshot().subscriptionsByStream).toEqual({
      [MiniappStreamType.BUTTON_PRESS]: [packageName],
    })

    expect(localMiniappRuntime.subscribe(packageName, [])).toEqual({ok: true})
    expect(localMiniappRuntime.getButtonPressSubscribers()).toEqual([])

    unsubscribe()
    expect(changes).toEqual([[packageName], []])
  })

  it("a press reaches each miniapp before its photo, and only onButtonPhoto miniapps get one", () => {
    const never = new Promise<never>(() => {})
    Object.assign(BluetoothSdk, {
      subscribeButtonPhotos: jest.fn(async () => {}),
      buttonCapture: (requestId: string) => ({requestId, captured: never, photo: () => never, release: async () => {}}),
    })
    const received: Array<{app: string; stream: string; data: unknown}> = []
    const collect = (app: string) => (raw: string) => {
      const {type, streamType: stream, data} = JSON.parse(raw).payload
      if (type === "miniapp_event") received.push({app, stream, data})
    }
    const manifest = {name: "x", version: "1", permissions: [{type: "CAMERA"}]} as never
    localMiniappRuntime.registerApp(packageName, collect("photo"), manifest)
    localMiniappRuntime.registerApp("com.example.press", collect("press"), manifest)
    const send = (app: string, subscriptions: unknown[]) =>
      localMiniappRuntime.handleRawMessage(
        app,
        JSON.stringify({payload: {type: MiniappRequestType.SUBSCRIBE, subscriptions}}),
      )
    send(packageName, [MiniappStreamType.BUTTON_PRESS, {stream: MiniappStreamType.BUTTON_PHOTO, options: {}}])
    send("com.example.press", [MiniappStreamType.BUTTON_PRESS])

    const press = {type: "button_press", buttonId: "camera", pressType: "short", timestamp: 1} as const
    localMiniappRuntime.handleButtonPress({...press, photo: "button-1"})
    localMiniappRuntime.handleButtonPress({...press, local: true})

    expect(received.map(({app, stream}) => `${app} ${stream}`)).toEqual([
      "photo button_press",
      "press button_press",
      "photo button_photo",
      "photo button_press",
      "press button_press",
    ])
    // The photo's ID stays the Mentra App's own.
    expect(received[0].data).not.toHaveProperty("photo")
    localMiniappRuntime.unregisterApp("com.example.press")
  })
})
