import {afterEach, describe, expect, test} from "bun:test"

import {
  codeRead,
  completeCodeScan,
  getCodeScanRequest,
  requestPhoneCodeScan,
  subscribeCodeScan,
} from "./codeScanRequest"

describe("codeScanRequest", () => {
  afterEach(() => {
    completeCodeScan({cancelled: true})
  })

  test("exposes a stable snapshot for the pending overlay", async () => {
    const seen: Array<number | null> = []
    const unsubscribe = subscribeCodeScan(() => {
      seen.push(getCodeScanRequest()?.id ?? null)
    })

    const pending = requestPhoneCodeScan({types: ["qr"], title: "Scan meeting QR"})
    const first = getCodeScanRequest()
    expect(getCodeScanRequest()).toBe(first)
    expect(first).toMatchObject({options: {types: ["qr"], title: "Scan meeting QR"}})

    completeCodeScan({data: "https://meet.google.com/abc-defg-hij", type: "qr"})
    await expect(pending).resolves.toEqual({data: "https://meet.google.com/abc-defg-hij", type: "qr"})
    expect(getCodeScanRequest()).toBeNull()
    expect(seen).toEqual([first!.id, null])
    unsubscribe()
  })

  test("a newer scan cancels the older one", async () => {
    const first = requestPhoneCodeScan({types: ["qr"]})
    const second = requestPhoneCodeScan({types: ["ean13"]})
    await expect(first).resolves.toEqual({cancelled: true})
    completeCodeScan({cancelled: true})
    await expect(second).resolves.toEqual({cancelled: true})
  })

  test("completeCodeScan is a no-op when nothing is pending", () => {
    expect(() => completeCodeScan({data: "late", type: "qr"})).not.toThrow()
    expect(getCodeScanRequest()).toBeNull()
  })

  test("a stale request ID cannot answer the current scan", async () => {
    const first = requestPhoneCodeScan({types: ["qr"]})
    const firstId = getCodeScanRequest()!.id
    const second = requestPhoneCodeScan({types: ["ean13"]})
    const secondId = getCodeScanRequest()!.id
    await expect(first).resolves.toEqual({cancelled: true})

    completeCodeScan({data: "stale", type: "qr"}, firstId)
    expect(getCodeScanRequest()?.id).toBe(secondId)

    completeCodeScan({data: "4006381333931", type: "ean13"}, secondId)
    await expect(second).resolves.toEqual({data: "4006381333931", type: "ean13"})
  })

  test("a throwing subscriber cannot leave a scan pending", async () => {
    const unsubscribe = subscribeCodeScan(() => {
      throw new Error("overlay exploded")
    })
    try {
      const pending = requestPhoneCodeScan({types: ["qr"]})
      expect(() => completeCodeScan({data: "ok", type: "qr"})).not.toThrow()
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
