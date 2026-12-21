// Exercises the real island DeviceEventRouter by path (not via "@mentra/engine",
// which jest mocks): inbound device BLE events must route into island stores, the
// process event bus (which island's own gallerySyncService listens on), the photo
// coordinator, and local miniapps — so a bare OEM gets device data, not just the
// Mentra app.
import {startDeviceEventRouter, stopDeviceEventRouter} from "../../../modules/engine/src/services/DeviceEventRouter"
import {useGlassesStore} from "../../../modules/engine/src/stores/glasses"
import {useSettingsStore} from "../../../modules/engine/src/stores/settings"
import GlobalEventEmitter from "../../../modules/engine/src/utils/GlobalEventEmitter"
import {phonePhotoCoordinator} from "../../../modules/engine/src/services/PhonePhotoCoordinator"
import localMiniappRuntime from "../../../modules/engine/src/services/LocalMiniappRuntime"
import localSttFallbackCoordinator from "../../../modules/engine/src/services/LocalSttFallbackCoordinator"
import {emitBluetoothSdkEvent, resetBluetoothSdkMock} from "@/test-utils/mockBluetoothSdk"

// The store object is shared across tests, so a spy created earlier can still hold its calls.
const spyOnSetSetting = () => {
  const spy = jest.spyOn(useSettingsStore.getState(), "setSetting")
  spy.mockClear()
  return spy
}

describe("DeviceEventRouter", () => {
  beforeEach(() => {
    resetBluetoothSdkMock()
    useGlassesStore.getState().reset()
    jest.restoreAllMocks()
    startDeviceEventRouter()
  })

  afterEach(() => {
    stopDeviceEventRouter()
  })

  it("projects hotspot_status_change into the store AND onto the event bus (the gallery-sync feed)", () => {
    const emitSpy = jest.spyOn(GlobalEventEmitter, "emit")
    emitBluetoothSdkEvent("hotspot_status_change", {
      type: "hotspot_status_change",
      state: "enabled",
      ssid: "MentraHotspot",
      password: "pw",
      localIp: "192.168.1.1",
    })
    expect(useGlassesStore.getState().hotspot).toMatchObject({state: "enabled", ssid: "MentraHotspot"})
    expect(emitSpy).toHaveBeenCalledWith(
      "hotspot_status_change",
      expect.objectContaining({enabled: true, ssid: "MentraHotspot", local_ip: "192.168.1.1"}),
    )
  })

  it("projects standalone wifi_status_change into the glasses store", () => {
    emitBluetoothSdkEvent("wifi_status_change", {type: "wifi_status_change", state: "connected", ssid: "Net"})
    expect(useGlassesStore.getState().wifi).toMatchObject({state: "connected", ssid: "Net"})
  })

  describe("glasses_wifi forward carries the BLE leg separately", () => {
    const wifiForwards = (spy: jest.SpyInstance) =>
      spy.mock.calls.filter(([stream]) => stream === "glasses_wifi").map(([, data]) => data)

    it("BLE drop flips connected=false but reports linkConnected=false so miniapps can tell it apart", () => {
      const store = useGlassesStore.getState()
      store.setGlassesInfo({
        connection: {state: "connected"} as never,
        wifi: {state: "connected", ssid: "Net"} as never,
      })
      const fwdSpy = jest.spyOn(localMiniappRuntime, "forwardEvent")
      fwdSpy.mockClear()

      useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"} as never})

      expect(wifiForwards(fwdSpy).at(-1)).toEqual(
        expect.objectContaining({connected: false, linkConnected: false, ssid: undefined}),
      )
    })

    it("Wi-Fi drop with BLE up reports connected=false and linkConnected=true", () => {
      const store = useGlassesStore.getState()
      store.setGlassesInfo({
        connection: {state: "connected"} as never,
        wifi: {state: "connected", ssid: "Net"} as never,
      })
      const fwdSpy = jest.spyOn(localMiniappRuntime, "forwardEvent")
      fwdSpy.mockClear()

      emitBluetoothSdkEvent("wifi_status_change", {type: "wifi_status_change", state: "disconnected"})

      expect(wifiForwards(fwdSpy).at(-1)).toEqual(expect.objectContaining({connected: false, linkConnected: true}))
    })

    it("both up reports connected=true with ssid", () => {
      useGlassesStore.getState().setGlassesInfo({connection: {state: "connected"} as never})
      const fwdSpy = jest.spyOn(localMiniappRuntime, "forwardEvent")
      fwdSpy.mockClear()

      emitBluetoothSdkEvent("wifi_status_change", {type: "wifi_status_change", state: "connected", ssid: "Net"})

      expect(wifiForwards(fwdSpy).at(-1)).toEqual(
        expect.objectContaining({connected: true, linkConnected: true, ssid: "Net"}),
      )
    })
  })

  describe("glasses_wear forward (session.glasses.onWearState)", () => {
    const wearForwards = (spy: jest.SpyInstance) =>
      spy.mock.calls.filter(([stream]) => stream === "glasses_wear").map(([, data]) => data)
    const settings = {
      wearDetectionEnabled: true,
      unwornPowerOffEnabled: true,
      unwornPowerOffTimeoutMs: 600_000,
      supported: {wearSensor: true, unwornPowerOffTimeout: true},
    }

    it("stores wear_settings and forwards the settings with the state", () => {
      useGlassesStore.getState().setGlassesInfo({connection: {state: "connected"} as never})
      const fwdSpy = jest.spyOn(localMiniappRuntime, "forwardEvent")
      fwdSpy.mockClear()

      emitBluetoothSdkEvent("wear_settings", settings)

      expect(useGlassesStore.getState().wearSettings).toEqual(settings)
      expect(wearForwards(fwdSpy).at(-1)).toEqual({
        state: "unknown",
        wearDetectionEnabled: true,
        unwornPowerOffEnabled: true,
        unwornPowerOffTimeoutMs: 600_000,
        timestamp: expect.any(Number),
      })
    })

    it("replaces settings left from an earlier run with what the getter reads now", async () => {
      stopDeviceEventRouter()
      useGlassesStore.getState().setGlassesInfo({wearSettings: {...settings, unwornPowerOffTimeoutMs: 1_200_000}})
      const BluetoothSdk = jest.requireMock("@mentra/bluetooth-sdk").default
      BluetoothSdk.getWearSettings.mockResolvedValueOnce(settings)

      startDeviceEventRouter()
      await new Promise((resolve) => setImmediate(resolve))

      expect(useGlassesStore.getState().wearSettings).toEqual(settings)
    })

    it("forwards each change of the state once, and unknown on disconnect", () => {
      useGlassesStore.getState().setGlassesInfo({connection: {state: "connected"} as never})
      emitBluetoothSdkEvent("wear_settings", settings)
      const fwdSpy = jest.spyOn(localMiniappRuntime, "forwardEvent")
      fwdSpy.mockClear()

      useGlassesStore.getState().setGlassesInfo({wearState: "worn"})
      useGlassesStore.getState().setGlassesInfo({batteryLevel: 50})
      useGlassesStore.getState().setGlassesInfo({wearState: "not_worn"})
      useGlassesStore.getState().setGlassesInfo({connection: {state: "disconnected"} as never})

      expect(wearForwards(fwdSpy).map((data) => data.state)).toEqual(["worn", "not_worn", "unknown"])
      expect(useGlassesStore.getState().wearState).toBe("unknown")
    })
  })

  it("projects battery_status into the store and local miniapp stream", () => {
    const fwdSpy = jest.spyOn(localMiniappRuntime, "forwardEvent")
    emitBluetoothSdkEvent("battery_status", {
      type: "battery_status",
      level: 88,
      charging: true,
      timestamp: 123456,
    })

    expect(useGlassesStore.getState()).toEqual(
      expect.objectContaining({
        batteryLevel: 88,
        charging: true,
      }),
    )
    expect(fwdSpy).toHaveBeenCalledWith(
      "glasses_battery_update",
      expect.objectContaining({level: 88, charging: true, timestamp: 123456}),
    )
  })

  it("bridges gallery_status onto the event bus", () => {
    const emitSpy = jest.spyOn(GlobalEventEmitter, "emit")
    emitBluetoothSdkEvent("gallery_status", {
      type: "gallery_status",
      photos: 3,
      videos: 1,
      total: 4,
      hasContent: true,
      cameraBusy: false,
    })
    expect(emitSpy).toHaveBeenCalledWith(
      "gallery_status",
      expect.objectContaining({photos: 3, videos: 1, total: 4, has_content: true}),
    )
  })

  it("persists hardware-originated save_setting into the settings store", async () => {
    const setSpy = jest.spyOn(useSettingsStore.getState(), "setSetting")
    emitBluetoothSdkEvent("save_setting", {type: "save_setting", key: "brightness", value: 42})
    expect(setSpy).toHaveBeenCalledWith("brightness", 42)
  })

  describe("pairing_state_changed mirrors the SDK pairing state", () => {
    it("starts in the normal state", () => {
      expect(useGlassesStore.getState().pairingState).toEqual({state: "normal"})
    })

    it.each([
      ["pairing_mode", {state: "pairing_mode", windowId: 7, endsAtMs: 1_900_000_000_000}],
      ["pairing_rejected", {state: "pairing_rejected"}],
      ["normal", {state: "normal"}],
    ])("mirrors %s into the glasses store", (_label, state) => {
      emitBluetoothSdkEvent("pairing_state_changed", {state})
      expect(useGlassesStore.getState().pairingState).toEqual(state)
    })

    it("keeps no owner-lost setting: the SDK pairing state is the only source", () => {
      const setSpy = spyOnSetSetting()
      emitBluetoothSdkEvent("pairing_state_changed", {state: {state: "pairing_rejected"}})
      emitBluetoothSdkEvent("entering_pairing_mode", {window_ms: 300_000, window_id: 7})
      emitBluetoothSdkEvent("owner_replaced", {reason: "entering_pairing_mode"})
      useGlassesStore.getState().setGlassesInfo({connection: {state: "connected"} as never})
      expect(setSpy).not.toHaveBeenCalled()
    })
  })

  it("routes an owned photo_response error to the photo coordinator and drops non-owned ones", () => {
    const errorSpy = jest.spyOn(phonePhotoCoordinator, "handlePhotoError").mockImplementation(() => {})
    jest.spyOn(phonePhotoCoordinator, "owns").mockImplementation((requestId: string) => requestId === "owned")

    // Non-owned responses used to relay to the Cloud V1 photo pipeline; they now drop.
    emitBluetoothSdkEvent("photo_response", {
      type: "photo_response",
      state: "success",
      requestId: "not-owned",
      uploadUrl: "https://example.com/p.jpg",
      timestamp: 1,
    })
    expect(errorSpy).not.toHaveBeenCalled()

    emitBluetoothSdkEvent("photo_response", {
      type: "photo_response",
      state: "error",
      requestId: "owned",
      errorCode: "GLASSES_ERROR",
      errorMessage: "boom",
      timestamp: 2,
    })
    expect(errorSpy).toHaveBeenCalledWith("owned", "GLASSES_ERROR", "boom")
  })

  it("forwards button_press to local miniapps", () => {
    const fwdSpy = jest.spyOn(localMiniappRuntime, "forwardEvent")
    emitBluetoothSdkEvent("button_press", {type: "button_press", buttonId: "main", pressType: "short"})
    expect(fwdSpy).toHaveBeenCalledWith("button_press", expect.objectContaining({buttonId: "main"}))
  })

  it("forwards local_transcription to local miniapps (transcription:<lang>) when STT fallback is active", () => {
    jest.spyOn(localSttFallbackCoordinator, "isActive").mockReturnValue(true)
    const fwdSpy = jest.spyOn(localMiniappRuntime, "forwardEvent")
    fwdSpy.mockClear()
    emitBluetoothSdkEvent("local_transcription", {
      type: "local_transcription",
      text: "hello",
      isFinal: true,
      transcribeLanguage: "fr-FR",
    })
    expect(fwdSpy).toHaveBeenCalledWith("transcription:fr-FR", expect.objectContaining({text: "hello"}), "local")
  })

  it("drops local_transcription when STT fallback is inactive (cloud STT owns delivery)", () => {
    jest.spyOn(localSttFallbackCoordinator, "isActive").mockReturnValue(false)
    const fwdSpy = jest.spyOn(localMiniappRuntime, "forwardEvent")
    fwdSpy.mockClear()
    emitBluetoothSdkEvent("local_transcription", {
      type: "local_transcription",
      text: "hi",
      isFinal: true,
      transcribeLanguage: "en-US",
    })
    expect(fwdSpy).not.toHaveBeenCalledWith(expect.stringContaining("transcription:"), expect.anything())
  })
})
