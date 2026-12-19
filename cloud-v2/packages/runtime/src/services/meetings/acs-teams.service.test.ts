import {afterEach, beforeEach, describe, expect, test} from "bun:test"

import {
  ACS_GUEST_STATE_MAX_ENTRIES,
  getAcsGuestStateSizeForTests,
  mintAcsGuestToken,
  resetAcsTeamsAuthCache,
  setAcsIdentityClientForTests,
  teamsSubjectFor,
  exchangeAcsTeamsUserToken,
  type AcsIdentityClient,
} from "./acs-teams.service"

/** A Runtime caller Core signed in with Microsoft. */
function signedIn(federated: {tid: string; oid: string; issuer?: string; providerKind?: string}, tenantId = "tenant") {
  return {
    mentraUserId: "user-1",
    tenantId,
    sessionId: "sess",
    jti: "jti",
    exp: 0,
    federatedIdentity: {
      providerId: "workforce",
      providerKind: federated.providerKind ?? "microsoft-entra",
      issuer: federated.issuer ?? `https://login.microsoftonline.com/${federated.tid}/v2.0`,
      subject: federated.oid,
      directoryTenantId: federated.tid,
    },
  }
}

describe("ACS Teams opaque subject tokens", () => {
  const names = ["ENTRA_TENANT_ID", "ENTRA_CLIENT_ID", "ACS_CONNECTION_STRING"] as const
  let saved: (string | undefined)[]
  const expected = {tid: "tenant-1", oid: "employee-1"}
  beforeEach(() => {
    saved = names.map((name) => process.env[name])
    process.env.ENTRA_TENANT_ID = expected.tid
    process.env.ENTRA_CLIENT_ID = "mobile-client"
    process.env.ACS_CONNECTION_STRING = "endpoint=https://test.communication.azure.com/;accesskey=test"
  })
  afterEach(() => {
    names.forEach((name, i) => {
      if (saved[i] === undefined) delete process.env[name]
      else process.env[name] = saved[i]
    })
    resetAcsTeamsAuthCache()
  })

  test("lets Microsoft validate opaque tokens against the trusted user and application", async () => {
    const opaque = "opaque-microsoft-token-not-a-jwt"
    setAcsIdentityClientForTests({
      async createUserAndToken() {
        throw new Error("must not mint a guest")
      },
      async getTokenForTeamsUser(input) {
        expect(input).toEqual({teamsUserAadToken: opaque, userObjectId: expected.oid, clientId: "mobile-client"})
        return {token: "teams-credential", expiresOn: new Date("2030-01-01")}
      },
    })
    expect(await exchangeAcsTeamsUserToken(teamsSubjectFor(signedIn(expected), opaque))).toMatchObject({
      identityMode: "teams-user",
    })
  })

  test("rejects another directory, issuer or sign-in kind before contacting Microsoft", () => {
    expect(() => teamsSubjectFor(signedIn({...expected, tid: "other"}), "opaque")).toThrow("rejected")
    expect(() => teamsSubjectFor(signedIn({...expected, oid: ""}), "opaque")).toThrow("rejected")
    expect(() =>
      teamsSubjectFor(signedIn({...expected, issuer: "https://login.microsoftonline.com/other/v2.0"}), "opaque"),
    ).toThrow("rejected")
    expect(() => teamsSubjectFor(signedIn({...expected, providerKind: "oidc"}), "opaque")).toThrow("rejected")
    expect(() => teamsSubjectFor({...signedIn(expected), federatedIdentity: undefined}, "opaque")).toThrow("rejected")
  })

  describe("on hosted Mentra (organizations)", () => {
    const acme = {tid: "4a1c2b3d-0000-4000-8000-00000000a001", oid: "6b7c8d9e-0000-4000-8000-0000000000e1"}
    const globex = "4a1c2b3d-0000-4000-8000-00000000b002"
    beforeEach(() => {
      process.env.ENTRA_TENANT_ID = "organizations"
    })

    test("takes the person of any directory Core signed in, keyed entra:<tid>", () => {
      for (const tid of [acme.tid, globex]) {
        expect(teamsSubjectFor(signedIn({...acme, tid}, `entra:${tid}`), "opaque")).toEqual({
          token: "opaque",
          tenantId: tid,
          objectId: acme.oid,
        })
      }
    })

    test("refuses a sign-in that isn't Mentra's multitenant app's", () => {
      // Another sign-in source on the same Core: its people aren't keyed by their directory.
      expect(() => teamsSubjectFor(signedIn(acme, "workforce"), "opaque")).toThrow("rejected")
      // Keyed by another directory than the one the identity names.
      expect(() => teamsSubjectFor(signedIn(acme, `entra:${globex}`), "opaque")).toThrow("rejected")
      // Not a directory, or Microsoft's personal accounts.
      expect(() => teamsSubjectFor(signedIn({...acme, tid: "common"}, "entra:common"), "opaque")).toThrow("rejected")
      const consumer = "9188040d-6c67-4c5b-b112-36a304b66dad"
      expect(() => teamsSubjectFor(signedIn({...acme, tid: consumer}, `entra:${consumer}`), "opaque")).toThrow(
        "rejected",
      )
    })

    test("exchanges the token for the person's own directory, against Mentra's app", async () => {
      setAcsIdentityClientForTests({
        async createUserAndToken() {
          throw new Error("must not mint a guest")
        },
        async getTokenForTeamsUser(input) {
          expect(input).toEqual({teamsUserAadToken: "opaque", userObjectId: acme.oid, clientId: "mobile-client"})
          return {token: "teams-credential", expiresOn: new Date("2030-01-01")}
        },
      })
      const subject = teamsSubjectFor(signedIn(acme, `entra:${acme.tid}`), "opaque")
      expect(await exchangeAcsTeamsUserToken(subject)).toMatchObject({identityMode: "teams-user"})
      await expect(exchangeAcsTeamsUserToken({...subject, tenantId: "common"})).rejects.toThrow("Runtime identity")
    })
  })

  test.each([400, 401, 403, 429, 500])(
    "preserves Microsoft rejection %s without leaking its request",
    async (statusCode) => {
      setAcsIdentityClientForTests({
        async createUserAndToken() {
          throw new Error("must not mint a guest")
        },
        async getTokenForTeamsUser() {
          throw Object.assign(new Error("secret-token"), {statusCode, request: {body: "secret-token"}})
        },
      })
      try {
        await exchangeAcsTeamsUserToken(teamsSubjectFor(signedIn(expected), "opaque"))
        throw new Error("expected failure")
      } catch (error) {
        expect(String(error)).not.toContain("secret-token")
        expect(String(error)).toContain(
          statusCode < 429 ? "could not verify" : statusCode === 429 ? "busy" : "unavailable",
        )
      }
    },
  )
})

describe("ACS guest credentials", () => {
  const previousConnectionString = process.env.ACS_CONNECTION_STRING

  afterEach(() => {
    resetAcsTeamsAuthCache()
    if (previousConnectionString === undefined) delete process.env.ACS_CONNECTION_STRING
    else process.env.ACS_CONNECTION_STRING = previousConnectionString
  })

  test("creates one guest identity and reuses its fresh token for the authenticated user", async () => {
    process.env.ACS_CONNECTION_STRING = "endpoint=https://test.communication.azure.com/;accesskey=test"
    let creates = 0
    const expiresOn = new Date(Date.now() + 60 * 60 * 1000)
    setAcsIdentityClientForTests({
      async createUserAndToken(scopes, options) {
        creates += 1
        expect(scopes).toEqual(["voip"])
        expect(options.tokenExpiresInMinutes).toBe(120)
        return {
          token: "guest-token",
          expiresOn,
          user: {communicationUserId: "guest-user"},
        }
      },
      async getTokenForTeamsUser() {
        throw new Error("not used")
      },
    } satisfies AcsIdentityClient)

    const first = await mintAcsGuestToken("tenant:user")
    const second = await mintAcsGuestToken("tenant:user")

    expect(first).toEqual({
      token: "guest-token",
      expiresOn: expiresOn.toISOString(),
      identityMode: "guest",
      acsUserId: "guest-user",
    })
    expect(second).toEqual(first)
    expect(creates).toBe(1)
  })

  test("shares one ACS request across concurrent guest-token callers", async () => {
    process.env.ACS_CONNECTION_STRING = "endpoint=https://test.communication.azure.com/;accesskey=test"
    let creates = 0
    let releaseCreate: (() => void) | undefined
    const createMayFinish = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    setAcsIdentityClientForTests({
      async createUserAndToken() {
        creates += 1
        await createMayFinish
        return {
          token: "shared-token",
          expiresOn: new Date(Date.now() + 60 * 60 * 1000),
          user: {communicationUserId: "shared-user"},
        }
      },
      async getTokenForTeamsUser() {
        throw new Error("not used")
      },
    } satisfies AcsIdentityClient)

    const requests = Array.from({length: 20}, () => mintAcsGuestToken("tenant:concurrent-user"))
    for (let attempt = 0; attempt < 10 && creates === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    expect(creates).toBe(1)
    releaseCreate?.()

    const credentials = await Promise.all(requests)
    expect(new Set(credentials.map(({token}) => token))).toEqual(new Set(["shared-token"]))
    expect(creates).toBe(1)
  })

  test("preserves an existing ACS identity across transient refresh failures", async () => {
    process.env.ACS_CONNECTION_STRING = "endpoint=https://test.communication.azure.com/;accesskey=test"
    let creates = 0
    let refreshes = 0
    setAcsIdentityClientForTests({
      async createUserAndToken() {
        creates += 1
        return {
          token: "expired-token",
          expiresOn: new Date(0),
          user: {communicationUserId: "stable-user"},
        }
      },
      async getToken(user) {
        expect(user.communicationUserId).toBe("stable-user")
        refreshes += 1
        if (refreshes === 1) throw {status: 401, code: "Denied"}
        return {
          token: "refreshed-token",
          expiresOn: new Date(Date.now() + 60 * 60 * 1000),
        }
      },
      async getTokenForTeamsUser() {
        throw new Error("not used")
      },
    } satisfies AcsIdentityClient)

    await mintAcsGuestToken("tenant:stable-user")
    await expect(mintAcsGuestToken("tenant:stable-user")).rejects.toMatchObject({status: 502})
    const refreshed = await mintAcsGuestToken("tenant:stable-user")

    expect(refreshed).toMatchObject({
      token: "refreshed-token",
      acsUserId: "stable-user",
    })
    expect(creates).toBe(1)
    expect(refreshes).toBe(2)
  })

  test("replaces an ACS identity after IdentityNotFound from the provider", async () => {
    process.env.ACS_CONNECTION_STRING = "endpoint=https://test.communication.azure.com/;accesskey=test"
    let creates = 0
    setAcsIdentityClientForTests({
      async createUserAndToken() {
        creates += 1
        return {
          token: `guest-token-${creates}`,
          expiresOn: creates === 1 ? new Date(0) : new Date(Date.now() + 60 * 60 * 1000),
          user: {communicationUserId: `guest-user-${creates}`},
        }
      },
      async getToken() {
        throw {status: 401, code: "IdentityNotFound"}
      },
      async getTokenForTeamsUser() {
        throw new Error("not used")
      },
    } satisfies AcsIdentityClient)

    await mintAcsGuestToken("tenant:missing-user")
    await expect(mintAcsGuestToken("tenant:missing-user")).rejects.toMatchObject({status: 502})
    const replacement = await mintAcsGuestToken("tenant:missing-user")

    expect(replacement.acsUserId).toBe("guest-user-2")
    expect(creates).toBe(2)
  })

  test("limits repeated guest-token mints for one authenticated user", async () => {
    process.env.ACS_CONNECTION_STRING = "endpoint=https://test.communication.azure.com/;accesskey=test"
    let tokenNumber = 0
    const expiredCredential = () => ({
      token: `guest-token-${++tokenNumber}`,
      expiresOn: new Date(0),
    })
    setAcsIdentityClientForTests({
      async createUserAndToken() {
        return {
          ...expiredCredential(),
          user: {communicationUserId: "guest-user"},
        }
      },
      async getToken() {
        return expiredCredential()
      },
      async getTokenForTeamsUser() {
        throw new Error("not used")
      },
    } satisfies AcsIdentityClient)

    for (let attempt = 0; attempt < 12; attempt += 1) {
      await mintAcsGuestToken("tenant:rate-limited-user")
    }
    await expect(mintAcsGuestToken("tenant:rate-limited-user")).rejects.toMatchObject({status: 429})
  })

  test("bounds guest identity state without evicting live ACS identities", async () => {
    process.env.ACS_CONNECTION_STRING = "endpoint=https://test.communication.azure.com/;accesskey=test"
    setAcsIdentityClientForTests({
      async createUserAndToken() {
        return {
          token: "guest-token",
          expiresOn: new Date(Date.now() + 60 * 60 * 1000),
          user: {communicationUserId: "guest-user"},
        }
      },
      async getTokenForTeamsUser() {
        throw new Error("not used")
      },
    } satisfies AcsIdentityClient)

    for (let userNumber = 0; userNumber < ACS_GUEST_STATE_MAX_ENTRIES + 2; userNumber += 1) {
      if (userNumber < ACS_GUEST_STATE_MAX_ENTRIES) {
        await mintAcsGuestToken(`tenant:user-${userNumber}`)
      } else {
        await expect(mintAcsGuestToken(`tenant:user-${userNumber}`)).rejects.toMatchObject({status: 503})
      }
    }

    expect(getAcsGuestStateSizeForTests()).toBe(ACS_GUEST_STATE_MAX_ENTRIES)
  })

  test("deletes an expired idle ACS identity before evicting its state", async () => {
    process.env.ACS_CONNECTION_STRING = "endpoint=https://test.communication.azure.com/;accesskey=test"
    const originalNow = Date.now
    const deletedUsers: string[] = []
    let now = 1_000_000
    Date.now = () => now
    try {
      setAcsIdentityClientForTests({
        async createUserAndToken() {
          return {
            token: "guest-token",
            expiresOn: new Date(now + 60 * 60 * 1000),
            user: {communicationUserId: "guest-user"},
          }
        },
        async deleteUser(user) {
          deletedUsers.push(user.communicationUserId)
        },
        async getTokenForTeamsUser() {
          throw new Error("not used")
        },
      } satisfies AcsIdentityClient)

      await mintAcsGuestToken("tenant:idle-user")
      now += 4 * 60 * 60 * 1000 + 1
      await mintAcsGuestToken("tenant:new-user")
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(deletedUsers).toEqual(["guest-user"])
      expect(getAcsGuestStateSizeForTests()).toBe(1)
    } finally {
      Date.now = originalNow
    }
  })

  test("evicts idle state when ACS reports the identity is already gone", async () => {
    process.env.ACS_CONNECTION_STRING = "endpoint=https://test.communication.azure.com/;accesskey=test"
    const originalNow = Date.now
    let now = 1_000_000
    let creates = 0
    Date.now = () => now
    try {
      setAcsIdentityClientForTests({
        async createUserAndToken() {
          creates += 1
          return {
            token: `guest-token-${creates}`,
            expiresOn: new Date(now + 60 * 60 * 1000),
            user: {communicationUserId: `guest-user-${creates}`},
          }
        },
        async deleteUser() {
          throw {status: 404, code: "IdentityNotFound"}
        },
        async getTokenForTeamsUser() {
          throw new Error("not used")
        },
      } satisfies AcsIdentityClient)

      await mintAcsGuestToken("tenant:gone-user")
      now += 4 * 60 * 60 * 1000 + 1
      await mintAcsGuestToken("tenant:new-user")

      const replacement = await mintAcsGuestToken("tenant:gone-user")
      expect(replacement.acsUserId).toBe("guest-user-3")
      expect(getAcsGuestStateSizeForTests()).toBe(2)
    } finally {
      Date.now = originalNow
    }
  })

  test("does not block unrelated issuance or delete a returning user's active identity", async () => {
    process.env.ACS_CONNECTION_STRING = "endpoint=https://test.communication.azure.com/;accesskey=test"
    const originalNow = Date.now
    let now = 1_000_000
    let creates = 0
    let releaseDeletion: (() => void) | undefined
    const deletionMayFinish = new Promise<void>((resolve) => {
      releaseDeletion = resolve
    })
    Date.now = () => now
    try {
      setAcsIdentityClientForTests({
        async createUserAndToken() {
          creates += 1
          return {
            token: `guest-token-${creates}`,
            expiresOn: new Date(now + 60 * 60 * 1000),
            user: {communicationUserId: `guest-user-${creates}`},
          }
        },
        async deleteUser() {
          await deletionMayFinish
        },
        async getToken() {
          throw new Error("cleanup must finish before a returning user mints")
        },
        async getTokenForTeamsUser() {
          throw new Error("not used")
        },
      } satisfies AcsIdentityClient)

      await mintAcsGuestToken("tenant:idle-user")
      now += 4 * 60 * 60 * 1000 + 1

      const unrelated = await mintAcsGuestToken("tenant:new-user")
      expect(unrelated.acsUserId).toBe("guest-user-2")

      let returningFinished = false
      const returning = mintAcsGuestToken("tenant:idle-user").then((credential) => {
        returningFinished = true
        return credential
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(returningFinished).toBe(false)

      releaseDeletion?.()
      expect((await returning).acsUserId).toBe("guest-user-3")
    } finally {
      Date.now = originalNow
    }
  })
})
