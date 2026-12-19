import {beforeEach, describe, expect, test} from "bun:test"
import {readFileSync} from "node:fs"

import {configure, resetForTests} from "../../runtime/bootstrap"
import {miniappProfile} from "../MiniappProfile"

describe("miniappProfile", () => {
  beforeEach(() => resetForTests())

  test("answers the host's name for the person, trimmed", async () => {
    configure({auth: {getProfile: async () => ({name: "  Company Sign-in Test Member "})}})
    expect(await miniappProfile()).toEqual({name: "Company Sign-in Test Member"})
  })

  test("an account with no name, a blank one, or a host that gives none answers null", async () => {
    for (const answer of [{name: null}, {name: ""}, {name: "  "}, {}, null, undefined]) {
      configure({auth: {getProfile: async () => answer}})
      expect(await miniappProfile()).toEqual({name: null})
    }
    configure({auth: {}})
    expect(await miniappProfile()).toEqual({name: null})
  })

  test("only the name crosses: nothing else the host's profile holds", async () => {
    configure({
      auth: {getProfile: async () => ({name: "Sam Rivera", email: "sam@example.com"}) as {name: string}},
    })
    expect(await miniappProfile()).toEqual({name: "Sam Rivera"})
  })
})

describe("LocalMiniappRuntime answers session.profile", () => {
  const source = readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")

  test("PROFILE_GET is dispatched, and refused to a miniapp that doesn't declare PROFILE", () => {
    expect(source).toContain("case MiniappRequestType.PROFILE_GET:")
    const start = source.search(/^ {2}private async handleProfileGet\(/m)
    expect(start).toBeGreaterThan(0)
    const body = source.slice(start, start + source.slice(start).search(/^ {2}}$/m))
    expect(body).toContain('permission.type?.toUpperCase() === "PROFILE"')
    expect(body).toContain("MiniappErrorCode.PERMISSION_NOT_DECLARED")
    expect(body).toContain("await miniappProfile()")
  })

  test("PROFILE is a declared permission the SDK sees as `profile`", () => {
    expect(source).toContain('PROFILE: "profile"')
  })
})
