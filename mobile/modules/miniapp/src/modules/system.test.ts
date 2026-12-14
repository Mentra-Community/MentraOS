/// <reference types="bun-types" />

import {describe, expect, test} from "bun:test"

import {MiniappRequestType} from "../protocol"
import type {MiniappSession} from "../session"
import {CODE_TYPES, SystemModule} from "./system"

function mockSession<T>(result: T) {
  const requestCalls: object[] = []
  const requestOptions: (object | undefined)[] = []
  const session = {
    sendRequest: (payload: object, options?: object) => {
      requestCalls.push(payload)
      requestOptions.push(options)
      return Promise.resolve(result)
    },
  } as unknown as MiniappSession

  return {session, requestCalls, requestOptions}
}

describe("SystemModule.scanCode", () => {
  test("sends miniapp_scan_code with the types it reads and no host timeout", async () => {
    const {session, requestCalls, requestOptions} = mockSession({data: "1HGCM82633A004352", type: "code39"})
    const system = new SystemModule(session)

    await expect(
      system.scanCode({types: ["code39", "code128"], title: "Scan the VIN", hint: "Point the camera"}),
    ).resolves.toEqual({data: "1HGCM82633A004352", type: "code39"})
    expect(requestCalls).toEqual([
      {
        type: MiniappRequestType.SCAN_CODE,
        types: ["code39", "code128"],
        title: "Scan the VIN",
        hint: "Point the camera",
      },
    ])
    expect(requestOptions).toEqual([{timeoutMs: 0}])
  })

  test("reads every kind of code when not told which", async () => {
    const {session, requestCalls} = mockSession({cancelled: true})
    await new SystemModule(session).scanCode()
    expect(requestCalls[0]).toEqual({type: MiniappRequestType.SCAN_CODE, types: [...CODE_TYPES]})
  })

  test("treats a missing result as cancelled", async () => {
    const {session} = mockSession(undefined)
    const system = new SystemModule(session)
    await expect(system.scanCode()).resolves.toEqual({cancelled: true})
  })
})
