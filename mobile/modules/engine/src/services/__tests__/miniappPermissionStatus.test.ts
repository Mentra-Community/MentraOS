import {describe, expect, test} from "bun:test"

import {miniappPermissionStatus, openPromptAndroidPermissions} from "../miniappPermissionStatus"

const granted =
  (...features: string[]) =>
  async (feature: string) =>
    features.includes(feature)

describe("miniappPermissionStatus", () => {
  test("lists the required OS permissions and the ones not granted", async () => {
    const status = await miniappPermissionStatus(
      [{type: "MICROPHONE"}, {type: "LOCATION", required: true}, {type: "CALENDAR", required: false}],
      granted("microphone"),
    )
    expect(status).toEqual({required: ["microphone", "location"], missing: ["location"]})
  })

  test("never counts the glasses' camera, which is no OS permission", async () => {
    const status = await miniappPermissionStatus([{type: "CAMERA"}, {type: "PHONE_CAMERA"}], granted())
    expect(status).toEqual({required: ["camera"], missing: ["camera"]})
  })

  test("expands ALL as a tap on the icon does", async () => {
    const status = await miniappPermissionStatus([{type: "ALL"}], granted("microphone", "calendar"))
    expect(status.required).toEqual([
      "microphone",
      "calendar",
      "post_notifications",
      "read_notifications",
      "location",
      "background_location",
    ])
    expect(status.missing).toEqual(["post_notifications", "read_notifications", "location", "background_location"])
  })

  test("needs nothing for a miniapp that declares nothing", async () => {
    expect(await miniappPermissionStatus([], granted())).toEqual({required: [], missing: []})
  })

  test("Mentra Maps on Android opens once foreground location is granted, as a tap on its icon does", async () => {
    const androidGranted =
      (...perms: string[]) =>
      async (feature: string) =>
        (openPromptAndroidPermissions(feature, 36) ?? []).some((p) => perms.includes(p))
    const maps = [{type: "LOCATION"}, {type: "BACKGROUND_LOCATION"}]
    expect(await miniappPermissionStatus(maps, androidGranted("android.permission.ACCESS_FINE_LOCATION"))).toEqual({
      required: ["location", "background_location"],
      missing: [],
    })
    expect(await miniappPermissionStatus(maps, androidGranted())).toEqual({
      required: ["location", "background_location"],
      missing: ["location", "background_location"],
    })
  })
})

describe("openPromptAndroidPermissions", () => {
  test("never asks for background location, which the icon tap never prompts for", () => {
    expect(openPromptAndroidPermissions("background_location", 36)).toEqual(["android.permission.ACCESS_FINE_LOCATION"])
    expect(openPromptAndroidPermissions("location", 29)).toEqual(["android.permission.ACCESS_FINE_LOCATION"])
  })

  test("asks nothing for notifications before Android 13, where there is nothing to grant", () => {
    expect(openPromptAndroidPermissions("post_notifications", 32)).toEqual([])
    expect(openPromptAndroidPermissions("post_notifications", 33)).toEqual(["android.permission.POST_NOTIFICATIONS"])
  })

  test("checks notification access another way", () => {
    expect(openPromptAndroidPermissions("read_notifications", 36)).toBeNull()
  })
})
