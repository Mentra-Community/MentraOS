/// <reference types="bun-types" />

import {afterEach, beforeEach, describe, expect, test} from "bun:test"

import {configure, getUiSeams, resetForTests, start, stop, updateUiSeams} from "../bootstrap"

const auth = {
  getSubjectToken: async () => ({token: "test", type: "supabase" as const}),
}

describe("updateUiSeams", () => {
  beforeEach(() => {
    resetForTests()
  })

  afterEach(async () => {
    await stop()
    resetForTests()
  })

  test("is ignored before configure", () => {
    updateUiSeams({
      scanCode: async () => ({cancelled: true}),
    })
    expect(getUiSeams().scanCode).toBeUndefined()
  })

  test("attaches scanCode after configure, including after start", async () => {
    configure({auth})
    expect(getUiSeams().scanCode).toBeUndefined()

    const scanCode = async () => ({data: "payload", type: "qr"} as const)
    updateUiSeams({scanCode})
    expect(getUiSeams().scanCode).toBe(scanCode)

    await start()
    const late = async () => ({cancelled: true} as const)
    updateUiSeams({scanCode: late})
    expect(getUiSeams().scanCode).toBe(late)
  })

  test("survives a configure() that is ignored after start", async () => {
    const scanCode = async () => ({cancelled: true} as const)
    configure({auth, ui: {scanCode}})
    await start()
    configure({auth, ui: {}})
    expect(getUiSeams().scanCode).toBe(scanCode)
  })
})
