/// <reference types="bun-types" />

import {beforeEach, expect, mock, test} from "bun:test"

import "../../__tests__/reactNativeTestMock"

// The phone conditions come from phoneReadiness alone; the glasses Wi-Fi link throws what the test sets.
const phone = {locationServices: true, wifi: true, storage: true, freeSpaceMB: 2000 as number | null}
mock.module("../phoneReadiness", () => ({phoneReadiness: async () => ({...phone})}))
class GlassesWifiError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}
let linkFailure: Error = new Error("link not reached")
mock.module("@mentra/bluetooth-sdk/glasses-wifi", () => ({
  GlassesWifiError,
  holdGlassesWifi: async () => {
    throw linkFailure
  },
}))
mock.module("react-native-ble-manager", () => ({default: {start: async () => {}, checkState: async () => "on"}}))
mock.module("react-native-wifi-reborn", () => ({default: {isEnabled: async () => true}}))
mock.module("@dr.pogodin/react-native-fs", () => ({}))
mock.module("@mentra/bluetooth-sdk/internal", () => ({default: {}}))
mock.module("../../../facades/permissions", () => ({
  permissions: {check: async () => true, request: async () => true},
  PermissionFeatures: {LOCATION: "location", LOCAL_WIFI: "local_wifi"},
}))
mock.module("../../../stores/settings", () => ({
  SETTINGS: {gallery_sync_explained: {key: "gallery_sync_explained"}},
  useSettingsStore: {getState: () => ({getSetting: () => true, setSetting: () => {}})},
}))
mock.module("../../../utils/permissions/MediaLibraryPermissions", () => ({MediaLibraryPermissions: {}}))
mock.module("../gallerySyncNotifications", () => ({gallerySyncNotifications: {requestPermissions: async () => {}}}))
mock.module("../gallerySettingsService", () => ({gallerySettingsService: {getAutoSaveToCameraRoll: async () => false}}))
mock.module("../localNetworkTransport", () => ({
  localNetworkTransport: {},
  localNetworkErrorDetails: (e: unknown) => e,
}))
mock.module("../localStorageService", () => ({localStorageService: {}}))
mock.module("../mediaProcessingQueue", () => ({mediaProcessingQueue: {reset: () => {}, abort: () => {}}}))
mock.module("../galleryTransferLedger", () => ({galleryTransferLedger: {}}))
mock.module("../cameraRollExportCoordinator", () => ({cameraRollExportCoordinator: {}}))
mock.module("../glassesGallery", () => ({fetchFile: async () => {}, listCaptures: async () => []}))
mock.module("../GalleryMediaIntegrityReportService", () => ({reportInvalidGalleryMedia: async () => {}}))
mock.module("../../glassesClockSync", () => ({fixGlassesClockIfSkewed: async () => {}}))

const {gallerySyncService} = await import("../gallerySyncService")
const {useGallerySyncStore} = await import("../../../stores/gallerySync")
const {useGlassesStore} = await import("../../../stores/glasses")
const {onGalleryNotice} = await import("../galleryNotices")

const notices: string[] = []
onGalleryNotice((notice) => notices.push(notice.code))

async function sync(): Promise<string | null> {
  await gallerySyncService.startSync()
  return useGallerySyncStore.getState().lastError
}

beforeEach(() => {
  Object.assign(phone, {locationServices: true, wifi: true, storage: true, freeSpaceMB: 2000})
  linkFailure = new Error("link not reached")
  notices.length = 0
  useGlassesStore.setState({connection: {state: "connected"}} as never)
})

test("a ready phone passes the pre-flight to the glasses Wi-Fi link", async () => {
  expect(await sync()).toBe("link not reached")
})

test("each unmet phone condition stops the sync with its own error and notice", async () => {
  Object.assign(phone, {storage: false, freeSpaceMB: 120})
  expect(await sync()).toBe("Insufficient storage space")
  Object.assign(phone, {storage: true, locationServices: false})
  expect(await sync()).toBe("Location Services disabled - enable in Settings and try again")
  Object.assign(phone, {locationServices: true, wifi: false})
  expect(await sync()).toBe("WiFi disabled - enable WiFi and try again")
  expect(notices).toEqual(["insufficient_storage", "location_services_off", "wifi_off"])
})

test("Wi-Fi switched off after the check still fails the same way at the link", async () => {
  linkFailure = new GlassesWifiError("SOFTAP_WIFI_DISABLED")
  expect(await sync()).toBe("WiFi disabled - enable WiFi and try again")
  expect(notices).toEqual(["wifi_off"])
})
