/// <reference types="bun-types" />
import {describe, expect, test} from "bun:test"

import {MiniappRequestType} from "../protocol"
import type {MiniappSession} from "../session"
import {ProfileModule} from "./profile"

function profile(sendRequest: MiniappSession["sendRequest"], declared: string[] = ["PROFILE"]) {
  const session = {
    sendRequest,
    _hasManifestPermission: (type: string) => declared.includes(type),
  } as unknown as MiniappSession
  return new ProfileModule(session)
}

describe("ProfileModule", () => {
  test("asks the host for the person's name, trimmed", async () => {
    const requests: unknown[] = []
    const module = profile(async (payload) => {
      requests.push(payload)
      return {name: "  Sarah Kim "}
    })
    expect(await module.get()).toEqual({name: "Sarah Kim"})
    expect(requests).toEqual([{type: MiniappRequestType.PROFILE_GET}])
  })

  test("an account with no name, a blank one or no answer is null, never an empty string", async () => {
    for (const answer of [{name: null}, {name: "   "}, {}, null, {name: 42}]) {
      expect(await profile(async () => answer).get()).toEqual({name: null})
    }
  })

  test("passes the host's refusal on", async () => {
    const refusal = {code: "PERMISSION_NOT_DECLARED", message: "PROFILE permission not declared"}
    await expect(
      profile(async () => {
        throw refusal
      }).get(),
    ).rejects.toEqual(refusal)
  })

  test("hasPermission reads the manifest", () => {
    expect(profile(async () => null).hasPermission).toBe(true)
    expect(profile(async () => null, []).hasPermission).toBe(false)
  })
})
