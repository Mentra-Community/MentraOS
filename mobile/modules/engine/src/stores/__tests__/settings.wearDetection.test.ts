/// <reference types="bun-types" />

import {beforeEach, describe, expect, mock, test} from "bun:test"
import {result as Res} from "typesafe-ts"

const WEAR_KEY = "wear_detection_enabled"
const POWER_OFF_KEY = "unworn_power_off_enabled"
const OLD_KEY = "auto_power_off_enabled"
const saved = new Map<string, unknown>()

mock.module("react-native-localize", () => ({getTimeZone: () => "UTC"}))
mock.module("../glasses", () => ({useGlassesStore: {getState: () => ({deviceModel: "Mentra Live"})}}))
mock.module("../../utils/storage", () => ({
  storage: {
    load: (key: string) => (saved.has(key) ? Res.ok(saved.get(key)) : Res.error(new Error("Missing value"))),
    loadSubKeys: () => Res.ok({}),
    save: (key: string, value: unknown) => {
      saved.set(key, value)
      return Res.ok(undefined)
    },
  },
}))

function restartSettings() {
  delete require.cache[require.resolve("../settings")]
  return require("../settings") as typeof import("../settings")
}

describe("wear detection settings", () => {
  beforeEach(() => {
    Object.assign(globalThis, {__DEV__: false})
    saved.clear()
  })

  test("a new install has wear detection on and the unworn power-off off", async () => {
    const {SETTINGS, useSettingsStore} = restartSettings()
    expect(SETTINGS[WEAR_KEY].defaultValue()).toBe(true)
    expect(SETTINGS[POWER_OFF_KEY].defaultValue()).toBe(false)

    const result = await useSettingsStore.getState().loadAllSettings()
    expect(result.is_error()).toBe(false)
    const bluetooth = useSettingsStore.getState().getBluetoothSettings()
    expect(bluetooth[WEAR_KEY]).toBe(true)
    expect(bluetooth[POWER_OFF_KEY]).toBe(false)
    expect(OLD_KEY in bluetooth).toBe(false)
  })

  test("both are synced to the glasses rather than kept app-side", async () => {
    const {SETTINGS, useSettingsStore} = restartSettings()
    expect(SETTINGS[WEAR_KEY].persist).toBe(true)
    expect(SETTINGS[POWER_OFF_KEY].persist).toBe(true)
    await useSettingsStore.getState().loadAllSettings()
    const bluetooth = useSettingsStore.getState().getBluetoothSettings()
    expect(WEAR_KEY in bluetooth).toBe(true)
    expect(POWER_OFF_KEY in bluetooth).toBe(true)
  })

  for (const old of [true, false]) {
    test(`the split turns wear detection on once and keeps the power-off ${old ? "on" : "off"} as it was`, async () => {
      saved.set(OLD_KEY, old)
      saved.set(WEAR_KEY, false)
      saved.set("migration:wear_detection_disabled_v5", true)
      const {useSettingsStore} = restartSettings()
      await useSettingsStore.getState().loadAllSettings()
      const bluetooth = useSettingsStore.getState().getBluetoothSettings()
      expect(bluetooth[WEAR_KEY]).toBe(true)
      expect(bluetooth[POWER_OFF_KEY]).toBe(old)
      expect(saved.get("migration:wear_split_v6")).toBe(true)
    })
  }

  test("a later choice survives the next launch", async () => {
    const {useSettingsStore} = restartSettings()
    await useSettingsStore.getState().loadAllSettings()
    await useSettingsStore.getState().setSetting(WEAR_KEY, false)
    await useSettingsStore.getState().setSetting(POWER_OFF_KEY, true)
    const restarted = restartSettings().useSettingsStore
    await restarted.getState().loadAllSettings()
    const bluetooth = restarted.getState().getBluetoothSettings()
    expect(bluetooth[WEAR_KEY]).toBe(false)
    expect(bluetooth[POWER_OFF_KEY]).toBe(true)
  })
})
