/// <reference types="bun-types" />

import {describe, expect, test} from "bun:test"

import type {ScanCodeOptions} from "../bootstrap"
import {invokeScanCodeSeam, ScanCodeNotConfiguredError} from "../scanCodeSeam"

describe("invokeScanCodeSeam", () => {
  test("throws NOT_IMPLEMENTED when the host overlay is not registered", async () => {
    await expect(invokeScanCodeSeam(undefined, {types: ["qr"]})).rejects.toMatchObject({
      name: "ScanCodeNotConfiguredError",
      code: "NOT_IMPLEMENTED",
    })
    expect(new ScanCodeNotConfiguredError()).toBeInstanceOf(Error)
  })

  test("forwards the code types, title and hint to the host seam", async () => {
    const calls: ScanCodeOptions[] = []
    const result = await invokeScanCodeSeam(
      async (options) => {
        calls.push(options)
        return {data: "1HGCM82633A004352", type: "code39"}
      },
      {types: ["code39", "code128", "code39"], title: "Scan the VIN", hint: "Point the camera", extra: 1},
    )
    expect(calls).toEqual([{types: ["code39", "code128"], title: "Scan the VIN", hint: "Point the camera"}])
    expect(result).toEqual({data: "1HGCM82633A004352", type: "code39"})
  })

  test("refuses no types or an unknown one before opening the camera", async () => {
    let opened = false
    const scan = async () => {
      opened = true
      return {cancelled: true} as const
    }
    await expect(invokeScanCodeSeam(scan, {types: []})).rejects.toMatchObject({code: "INVALID_ARGUMENT"})
    await expect(invokeScanCodeSeam(scan, {types: ["qr", "barcode"]})).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    })
    expect(opened).toBe(false)
  })

  test("a 3.4 scanQr request reads QR codes and gets the answer it expects", async () => {
    const calls: ScanCodeOptions[] = []
    const result = await invokeScanCodeSeam(
      async (options) => {
        calls.push(options)
        return {data: "https://meet.google.com/abc-defg-hij", type: "qr"}
      },
      {title: "Scan meeting QR", hint: 12},
      true,
    )
    expect(calls).toEqual([{types: ["qr"], title: "Scan meeting QR", hint: undefined}])
    expect(result).toEqual({data: "https://meet.google.com/abc-defg-hij"})
  })
})
