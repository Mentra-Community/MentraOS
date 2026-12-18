/**
 * Reading the app token Core gets for Mentra's own app in a company's directory (`readAppToken`): which claims say
 * the directory approved Mentra, in the shapes Microsoft documents for access tokens
 * (learn.microsoft.com/entra/identity-platform/access-token-claims-reference), not only the test fake's.
 */

import {randomUUID} from "node:crypto"

import {describe, expect, test} from "bun:test"

import {readAppToken} from "../packages/core/src/services/microsoft/tokens"

const CLIENT_ID = randomUUID()
const TID = randomUUID()

/** A token with these claims; its signature isn't read. */
function token(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${part({alg: "RS256", typ: "JWT", kid: "k"})}.${part(claims)}.c2lnbmF0dXJl`
}

describe("an app token for Mentra's own app", () => {
  test("v2.0 (the app's requestedAccessTokenVersion): aud is the client ID", () => {
    const reading = readAppToken(
      token({aud: CLIENT_ID, iss: `https://login.microsoftonline.com/${TID}/v2.0`, tid: TID, azp: CLIENT_ID, roles: ["Connect"], ver: "2.0", iat: 1_800_000_000}),
      TID,
      CLIENT_ID,
    )
    expect(reading).toEqual({roles: ["Connect"], problem: null, claims: {tid: TID, aud: [CLIENT_ID], ver: "2.0", issuedAt: 1_800_000_000}})
  })

  test("v1.0: aud is the app ID URI and iss the sts.windows.net issuer", () => {
    const reading = readAppToken(token({aud: `api://${CLIENT_ID}`, iss: `https://sts.windows.net/${TID}/`, tid: TID, appid: CLIENT_ID, roles: ["Connect"], ver: "1.0"}), TID, CLIENT_ID)
    expect(reading.problem).toBeNull()
    expect(reading.roles).toEqual(["Connect"])
  })

  test("no roles claim: the directory hasn't approved Mentra (or Microsoft doesn't show it yet)", () => {
    const reading = readAppToken(token({aud: CLIENT_ID, tid: TID, ver: "2.0"}), TID, CLIENT_ID)
    expect(reading).toMatchObject({roles: [], problem: null})
  })

  test("another directory's token, another app's, or not a JWT, says nothing about this directory", () => {
    const other = randomUUID()
    expect(readAppToken(token({aud: CLIENT_ID, tid: other, roles: ["Connect"]}), TID, CLIENT_ID)).toMatchObject({problem: "wrong_directory", claims: {tid: other}})
    expect(readAppToken(token({aud: "00000003-0000-0000-c000-000000000000", tid: TID, roles: ["Connect"]}), TID, CLIENT_ID)).toMatchObject({
      problem: "wrong_audience",
      claims: {aud: ["00000003-0000-0000-c000-000000000000"]},
    })
    expect(readAppToken("not-a-token", TID, CLIENT_ID)).toMatchObject({roles: [], problem: "not_a_jwt"})
  })
})
