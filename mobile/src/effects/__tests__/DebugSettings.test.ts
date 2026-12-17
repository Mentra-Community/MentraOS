import {provideDebugSettings} from "@/effects/DebugSettings"

// Gallery's own store and its exporter, as the switch updates them.
let mockCameraRoll = true
jest.mock("@mentra/engine-host-internal", () => ({
  cameraRollExportCoordinator: {setEnabled: async (enabled: boolean) => void (mockCameraRoll = enabled)},
  gallerySettingsService: {getAutoSaveToCameraRoll: async () => mockCameraRoll},
}))

const live1 = "ota_manifest_override_mentra_live"
const manifest = "https://ota.example.com/index.json"

test("a debug settings document becomes the app's debug settings, defaults for what it leaves out", async () => {
  expect(await provideDebugSettings(JSON.stringify({debug_mode: true, super_mode: true, [live1]: manifest}))).toEqual({
    held: {
      debug_mode: true,
      super_mode: true,
      [live1]: manifest,
      ota_manifest_override_mentra_live_2: null,
      auto_save_to_camera_roll: true,
    },
  })
  expect(await provideDebugSettings(JSON.stringify({debug_mode: true, theme_preference: "dark"}))).toEqual({
    error: "not debug settings: theme_preference",
  })
  expect(await provideDebugSettings(JSON.stringify({debug_mode: true, auto_save_to_camera_roll: false}))).toEqual({
    held: {
      debug_mode: true,
      super_mode: false,
      [live1]: null,
      ota_manifest_override_mentra_live_2: null,
      auto_save_to_camera_roll: false,
    },
  })
  expect(await provideDebugSettings(JSON.stringify({debug_mode: true}))).toEqual({
    held: {
      debug_mode: true,
      super_mode: false,
      [live1]: null,
      ota_manifest_override_mentra_live_2: null,
      auto_save_to_camera_roll: true,
    },
  })
  expect(await provideDebugSettings(JSON.stringify({auto_save_to_camera_roll: "off"}))).toEqual({
    error: "auto_save_to_camera_roll: not true or false",
  })
})
