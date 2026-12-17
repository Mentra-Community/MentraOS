import {provideDebugSettings} from "@/effects/DebugSettings"

const live1 = "ota_manifest_override_mentra_live"
const manifest = "https://ota.example.com/index.json"

test("a debug settings document becomes the app's debug settings, defaults for what it leaves out", async () => {
  expect(await provideDebugSettings(JSON.stringify({debug_mode: true, super_mode: true, [live1]: manifest}))).toEqual({
    held: {debug_mode: true, super_mode: true, [live1]: manifest, ota_manifest_override_mentra_live_2: null},
  })
  expect(await provideDebugSettings(JSON.stringify({debug_mode: true, theme_preference: "dark"}))).toEqual({
    error: "not debug settings: theme_preference",
  })
  expect(await provideDebugSettings(JSON.stringify({debug_mode: true}))).toEqual({
    held: {debug_mode: true, super_mode: false, [live1]: null, ota_manifest_override_mentra_live_2: null},
  })
})
