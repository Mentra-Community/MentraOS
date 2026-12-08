import {afterEach, describe, expect, test} from "bun:test"

import {
  codeRead,
  completePhoneCamera,
  getPhoneCameraRequest,
  requestPhoneCodeScan,
  requestPhonePhoto,
  subscribePhoneCamera,
} from "./phoneCameraRequest"

describe("phoneCameraRequest", () => {
  afterEach(() => {
    completePhoneCamera({cancelled: true})
  })

  test("exposes a stable snapshot for the pending overlay", async () => {
    const seen: Array<number | null> = []
    const unsubscribe = subscribePhoneCamera(() => {
      seen.push(getPhoneCameraRequest()?.id ?? null)
    })

    const pending = requestPhoneCodeScan({types: ["qr"], title: "Scan meeting QR"})
    const first = getPhoneCameraRequest()
    expect(getPhoneCameraRequest()).toBe(first)
    expect(first).toMatchObject({options: {types: ["qr"], title: "Scan meeting QR"}})

    completePhoneCamera({data: "https://meet.google.com/abc-defg-hij", type: "qr"})
    await expect(pending).resolves.toEqual({data: "https://meet.google.com/abc-defg-hij", type: "qr"})
    expect(getPhoneCameraRequest()).toBeNull()
    expect(seen).toEqual([first!.id, null])
    unsubscribe()
  })

  test("a photo request answers with the photo's file, and a newer request of either kind cancels it", async () => {
    const pending = requestPhonePhoto({maxLongSide: 2560})
    expect(getPhoneCameraRequest()).toMatchObject({kind: "photo", options: {maxLongSide: 2560}})
    const photo = {fileUri: "file:///cache/Camera/1.jpg", width: 2560, height: 1920, size: 812_000}
    completePhoneCamera(photo)
    await expect(pending).resolves.toEqual(photo)

    const earlier = requestPhonePhoto({})
    const scan = requestPhoneCodeScan({types: ["qr"]})
    await expect(earlier).resolves.toEqual({cancelled: true})
    expect(getPhoneCameraRequest()?.kind).toBe("scan")
    completePhoneCamera({cancelled: true})
    await expect(scan).resolves.toEqual({cancelled: true})
  })

  test("a newer scan cancels the older one", async () => {
    const first = requestPhoneCodeScan({types: ["qr"]})
    const second = requestPhoneCodeScan({types: ["ean13"]})
    await expect(first).resolves.toEqual({cancelled: true})
    completePhoneCamera({cancelled: true})
    await expect(second).resolves.toEqual({cancelled: true})
  })

  test("completePhoneCamera is a no-op when nothing is pending", () => {
    expect(() => completePhoneCamera({data: "late", type: "qr"})).not.toThrow()
    expect(getPhoneCameraRequest()).toBeNull()
  })

  test("a stale request ID cannot answer the current scan", async () => {
    const first = requestPhoneCodeScan({types: ["qr"]})
    const firstId = getPhoneCameraRequest()!.id
    const second = requestPhoneCodeScan({types: ["ean13"]})
    const secondId = getPhoneCameraRequest()!.id
    await expect(first).resolves.toEqual({cancelled: true})

    completePhoneCamera({data: "stale", type: "qr"}, firstId)
    expect(getPhoneCameraRequest()?.id).toBe(secondId)

    completePhoneCamera({data: "4006381333931", type: "ean13"}, secondId)
    await expect(second).resolves.toEqual({data: "4006381333931", type: "ean13"})
  })

  test("a throwing subscriber cannot leave a scan pending", async () => {
    const unsubscribe = subscribePhoneCamera(() => {
      throw new Error("overlay exploded")
    })
    try {
      const pending = requestPhoneCodeScan({types: ["qr"]})
      expect(() => completePhoneCamera({data: "ok", type: "qr"})).not.toThrow()
      await expect(pending).resolves.toEqual({data: "ok", type: "qr"})
    } finally {
      unsubscribe()
    }
  })

  test("a code read is the scan's answer only when it is a kind the scan asked for", () => {
    expect(codeRead("code128", "ABC-123", ["code39", "code128"])).toEqual({data: "ABC-123", type: "code128"})
    expect(codeRead("qr", "https://x.test", ["ean13"])).toBeNull()
    // iOS reads a UPC-A as an EAN-13, and expo-camera drops its leading 0: 12 digits.
    expect(codeRead("ean13", "036000291452", ["qr", "upc_a"])).toEqual({data: "036000291452", type: "upc_a"})
    expect(codeRead("ean13", "036000291452", ["ean13", "upc_a"])).toEqual({data: "036000291452", type: "upc_a"})
    expect(codeRead("ean13", "036000291452", ["ean13"])).toEqual({data: "0036000291452", type: "ean13"})
    expect(codeRead("ean13", "036000291452", ["qr"])).toBeNull()
    expect(codeRead("ean13", "4006381333931", ["ean13"])).toEqual({data: "4006381333931", type: "ean13"})
    expect(codeRead("ean13", "4006381333931", ["upc_a"])).toBeNull()
    expect(codeRead("upc_a", "036000291452", ["upc_a"])).toEqual({data: "036000291452", type: "upc_a"})
  })
})
