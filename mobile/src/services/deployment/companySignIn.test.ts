import {
  isMicrosoftConsentRequired,
  MicrosoftEntraDeploymentAuthProvider,
  sessionTokenTimeLeft,
} from "./auth/MicrosoftEntraDeploymentAuthProvider"
import {microsoftUserId, SignInChangedError} from "./auth/DeploymentAuthProvider"
import {microsoftSource, offersMentraAccount} from "./authSources"
import {type CompanyDiscovery, classifySignInAddress, decideCompanySignIn, discoverCompany} from "./companyDiscovery"
import {
  type CompanySignInSteps,
  CompanySignInRefusedError,
  companyRefusalFromCore,
  companyRefusalFromMicrosoft,
  companyRefusalRoute,
  companySessionEnd,
  companySignInUnderway,
  companySessionEndedCode,
  microsoftSignInEndedCode,
  signInWithCompanyAccount,
} from "./companySignInRefusal"
import {managedSignInStart, readManagedSignInConfiguration} from "./managedSignIn"
import {createOfficialManifest, MENTRA_MICROSOFT_APP_CLIENT_ID} from "./officialManifest"
import {DeploymentStore, type DeploymentStorage} from "./store"
import type {ActiveDeployment} from "./types"

class MemoryStorage implements DeploymentStorage {
  value: unknown = null
  load(): unknown {
    return this.value
  }
  save(value: ActiveDeployment): void {
    this.value = JSON.parse(JSON.stringify(value))
  }
  remove(): void {
    this.value = null
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return {status, ok: status < 400, json: async () => body} as Response
}

/** A fetch that answers with `respond`, and records what it was asked. */
function fakeFetch(respond: () => Promise<Response>) {
  return jest.fn(respond) as jest.Mock<Promise<Response>, []> & typeof fetch
}

describe("classifySignInAddress", () => {
  it("reads an address without @ as a Private Cloud's organization address", () => {
    expect(classifySignInAddress("  mentra.company.example ")).toEqual({
      kind: "organization",
      address: "mentra.company.example",
    })
  })

  it("splits a work email from a personal one", () => {
    expect(classifySignInAddress("Person@Company.Example")).toEqual({
      kind: "work-email",
      email: "person@company.example",
      domain: "company.example",
    })
    expect(classifySignInAddress("someone@gmail.com")).toEqual({
      kind: "personal-email",
      email: "someone@gmail.com",
      domain: "gmail.com",
    })
  })

  it.each(["", "   ", "@company.example", "a@b@company.example", "person@localhost", "person@-bad.example"])(
    "refuses %p",
    (raw) => {
      expect(classifySignInAddress(raw)).toEqual({kind: "invalid"})
    },
  )
})

describe("discoverCompany", () => {
  it("posts the email to Core's discovery and returns its answer", async () => {
    const answer: CompanyDiscovery = {
      result: "connected",
      domain: "company.example",
      organizationName: "Company",
      signIn: "microsoft",
    }
    const fetchImpl = fakeFetch(async () => jsonResponse(200, answer))
    await expect(
      discoverCompany("person@company.example", {coreUrl: "https://core.example/", fetchImpl}),
    ).resolves.toEqual(answer)
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://core.example/api/client/auth/discover",
      expect.objectContaining({method: "POST", body: JSON.stringify({email: "person@company.example"})}),
    )
  })

  it("passes on Core's refusals of a bad email", async () => {
    const fetchImpl = fakeFetch(async () => jsonResponse(400, {result: "invalid_email"}))
    await expect(discoverCompany("x@company.example", {coreUrl: "https://core.example", fetchImpl})).resolves.toEqual({
      result: "invalid_email",
    })
  })

  it("reads a Core without the endpoint as not offered", async () => {
    const fetchImpl = fakeFetch(async () => jsonResponse(404, {error: "not found"}))
    await expect(discoverCompany("x@company.example", {coreUrl: "https://core.example", fetchImpl})).resolves.toEqual({
      result: "not_offered",
    })
  })

  it("is unavailable when Core can't be reached or answers something else", async () => {
    const unreachable = fakeFetch(async () => {
      throw new TypeError("Network request failed")
    })
    const garbled = fakeFetch(async () => jsonResponse(200, {result: "connected"}))
    for (const fetchImpl of [unreachable, garbled]) {
      await expect(discoverCompany("x@company.example", {coreUrl: "https://core.example", fetchImpl})).resolves.toEqual(
        {result: "unavailable", domain: "company.example"},
      )
    }
  })
})

describe("decideCompanySignIn", () => {
  const domain = "company.example"
  const email = `person@${domain}`
  const answer = (found: CompanyDiscovery) => jest.fn(async () => found)

  it("asks Core nothing about an organization address, a personal email or a typo", async () => {
    const discover = jest.fn()
    await expect(decideCompanySignIn("mentra.company.example", discover)).resolves.toEqual({
      next: "organization",
      address: "mentra.company.example",
    })
    await expect(decideCompanySignIn("someone@outlook.com", discover)).resolves.toEqual({
      next: "message",
      reason: "personal",
      domain: "outlook.com",
    })
    await expect(decideCompanySignIn("person@", discover)).resolves.toEqual({next: "message", reason: "invalid"})
    expect(discover).not.toHaveBeenCalled()
  })

  it("opens Microsoft for a connected company", async () => {
    await expect(
      decideCompanySignIn(
        email,
        answer({result: "connected", domain, organizationName: "Company", signIn: "microsoft"}),
      ),
    ).resolves.toEqual({next: "microsoft", email, domain, organizationName: "Company"})
  })

  it("sends a directory that hasn't connected to the IT screen with its connect link", async () => {
    await expect(
      decideCompanySignIn(
        email,
        answer({
          result: "not_connected",
          domain,
          connectUrl: "https://connect.example/x",
          connectStartUrl: "https://connect.example/start",
        }),
      ),
    ).resolves.toEqual({
      next: "not-connected",
      email,
      domain,
      connectUrl: "https://connect.example/x",
      connectStartUrl: "https://connect.example/start",
    })
  })

  it.each([
    [{result: "personal", domain} as CompanyDiscovery, {reason: "personal", domain}],
    [{result: "not_found", domain} as CompanyDiscovery, {reason: "not-found", domain}],
    [{result: "unsupported_cloud", domain} as CompanyDiscovery, {reason: "unsupported-cloud", domain}],
    [{result: "unavailable", domain} as CompanyDiscovery, {reason: "unavailable", domain}],
    [{result: "invalid_email"} as CompanyDiscovery, {reason: "invalid"}],
    [{result: "not_offered"} as CompanyDiscovery, {reason: "not-offered", domain}],
  ])("stays on the screen for %o", async (found, message) => {
    await expect(decideCompanySignIn(email, answer(found))).resolves.toEqual({next: "message", ...message})
  })
})

describe("managed sign-in", () => {
  it("keeps only real values", async () => {
    const source = {
      getManagedSignInConfiguration: async () =>
        ({workEmail: "  person@company.example ", organizationAddress: "  ", hidePersonalSignIn: "yes"}) as never,
    }
    await expect(readManagedSignInConfiguration(source)).resolves.toEqual({workEmail: "person@company.example"})
  })

  it("is empty without the native module or when it fails", async () => {
    await expect(readManagedSignInConfiguration(null)).resolves.toEqual({})
    const failing = {
      getManagedSignInConfiguration: async () => {
        throw new Error("no restrictions manager")
      },
    }
    await expect(readManagedSignInConfiguration(failing)).resolves.toEqual({})
  })

  it("prefers the organization address, then the work email", () => {
    expect(managedSignInStart({organizationAddress: "mentra.company.example", workEmail: "p@company.example"})).toEqual(
      {kind: "company", address: "mentra.company.example"},
    )
    expect(managedSignInStart({workEmail: "p@company.example", hidePersonalSignIn: true})).toEqual({
      kind: "company",
      address: "p@company.example",
    })
    expect(managedSignInStart({hidePersonalSignIn: true})).toEqual({kind: "none"})
  })
})

describe("hosted Mentra's sign-in sources", () => {
  it("offers Mentra accounts and Mentra's multitenant Microsoft app", () => {
    const manifest = createOfficialManifest()
    expect(offersMentraAccount(manifest)).toBe(true)
    expect(microsoftSource(manifest)).toEqual({
      mode: "microsoft-entra",
      authorityUrl: "https://login.microsoftonline.com/organizations",
      clientId: MENTRA_MICROSOFT_APP_CLIENT_ID,
      sessionScopes: [`api://${MENTRA_MICROSOFT_APP_CLIENT_ID}/mentra.session`],
      teamsScopes: expect.any(Array),
      directoryScopes: [
        "https://graph.microsoft.com/User.Read",
        "https://graph.microsoft.com/User.Read.All",
        "https://graph.microsoft.com/People.Read",
        "https://graph.microsoft.com/Presence.Read.All",
      ],
    })
  })

  it("signs in with the email and domain as hints, and names the person's own directory as issuer", async () => {
    const token = {
      accountId: "account-1",
      subject: "employee-1",
      tenantId: "company-tenant",
      username: "person@company.example",
      displayName: "Person",
      accessToken: "microsoft-token",
      expiresAt: Date.now() + 60_000,
      scopes: [`api://${MENTRA_MICROSOFT_APP_CLIENT_ID}/mentra.session`],
    }
    const native = {
      getAccount: jest.fn(async () => token),
      signIn: jest.fn(async () => token),
      acquireToken: jest.fn(async () => token),
      signOut: jest.fn(async () => {}),
    }
    const provider = new MicrosoftEntraDeploymentAuthProvider({manifest: createOfficialManifest()}, native)

    const session = await provider.signIn({loginHint: "person@company.example", domainHint: "company.example"})

    expect(native.signIn).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: MENTRA_MICROSOFT_APP_CLIENT_ID,
        authorityUrl: "https://login.microsoftonline.com/organizations",
      }),
      [`api://${MENTRA_MICROSOFT_APP_CLIENT_ID}/mentra.session`],
      {loginHint: "person@company.example", domainHint: "company.example"},
    )
    expect(session.accessToken).toBe("microsoft-token")
    expect(session.identity.issuer).toBe("https://login.microsoftonline.com/company-tenant/v2.0")
    expect(microsoftUserId(session.identity)).toBe(
      `workspace:mentra-official:${encodeURIComponent("https://login.microsoftonline.com/company-tenant/v2.0")}:employee-1`,
    )
  })
})

describe("the Microsoft token Core is given", () => {
  const SESSION_SCOPE = `api://${MENTRA_MICROSOFT_APP_CLIENT_ID}/mentra.session`
  /** A JWT-shaped token issued `issuedMinutesAgo` ago (Core reads its `iat`). */
  const jwt = (issuedMinutesAgo: number) =>
    `x.${btoa(JSON.stringify({iat: Math.floor(Date.now() / 1000) - issuedMinutesAgo * 60}))}.y`
  const token = (accessToken: string, expiresInMinutes: number) => ({
    accountId: "a",
    subject: "s",
    tenantId: "t",
    username: "person@company.example",
    displayName: "Person",
    accessToken,
    expiresAt: Date.now() + expiresInMinutes * 60_000,
    scopes: [SESSION_SCOPE],
  })

  it("ends at the token's expiry, or an hour after it was issued if sooner", () => {
    expect(sessionTokenTimeLeft(token(jwt(0), 30))).toBeGreaterThan(29 * 60_000)
    // Valid for 40 more minutes, but issued 55 minutes ago: Core's session would last 5.
    const left = sessionTokenTimeLeft(token(jwt(55), 40))
    expect(left).toBeGreaterThan(4 * 60_000)
    expect(left).toBeLessThanOrEqual(5 * 60_000)
    expect(sessionTokenTimeLeft(token("opaque", 20))).toBeGreaterThan(19 * 60_000)
  })

  function providerWith(cached: ReturnType<typeof token>, fresh: ReturnType<typeof token>) {
    const native = {
      getAccount: jest.fn(async () => cached),
      signIn: jest.fn(async () => cached),
      acquireToken: jest.fn(async (_c: unknown, _s: string[], forceRefresh?: boolean) =>
        forceRefresh ? fresh : cached,
      ),
      signOut: jest.fn(async () => {}),
    }
    return {native, provider: new MicrosoftEntraDeploymentAuthProvider({manifest: createOfficialManifest()}, native)}
  }

  it("uses MSAL's cached token while Core would give it a session", async () => {
    const {native, provider} = providerWith(token(jwt(10), 50), token(jwt(0), 60))
    await expect(provider.getAccessToken({scopes: [SESSION_SCOPE]})).resolves.toBe(jwt(10))
    expect(native.acquireToken).toHaveBeenCalledTimes(1)
  })

  it("gets a fresh one when the cached token is near the end of Core's hour", async () => {
    const fresh = token(jwt(0), 75)
    const {native, provider} = providerWith(token(jwt(57), 30), fresh)
    await expect(provider.getAccessToken({scopes: [SESSION_SCOPE]})).resolves.toBe(fresh.accessToken)
    expect(native.acquireToken).toHaveBeenLastCalledWith(expect.any(Object), [SESSION_SCOPE], true)
  })

  it("gets a fresh one when the cached token is about to expire", async () => {
    const fresh = token(jwt(0), 75)
    const {provider} = providerWith(token(jwt(20), 3), fresh)
    await expect(provider.getAccessToken({scopes: [SESSION_SCOPE]})).resolves.toBe(fresh.accessToken)
  })
})

describe("confirming the signed-in person before a deletion", () => {
  const account = {
    accountId: "account-1",
    subject: "employee-1",
    tenantId: "company-tenant",
    username: "person@company.example",
    displayName: "Person",
  }
  const token = (subject: string) => ({
    ...account,
    subject,
    accessToken: `token-${subject}`,
    expiresAt: Date.now() + 60_000,
    scopes: [],
  })
  function providerSigningIn(signIn: () => Promise<ReturnType<typeof token>>) {
    const native = {
      getAccount: jest.fn(async () => account),
      signIn: jest.fn(signIn),
      acquireToken: jest.fn(async () => token("employee-1")),
      signOut: jest.fn(async () => {}),
    }
    return {native, provider: new MicrosoftEntraDeploymentAuthProvider({manifest: createOfficialManifest()}, native)}
  }

  it("has Microsoft ask the same person to sign in again, and returns the token issued now", async () => {
    const {native, provider} = providerSigningIn(async () => token("employee-1"))
    await expect(provider.confirmSignIn()).resolves.toBe("token-employee-1")
    expect(native.signIn).toHaveBeenCalledWith(
      expect.any(Object),
      [`api://${MENTRA_MICROSOFT_APP_CLIENT_ID}/mentra.session`],
      {loginHint: "person@company.example", prompt: "login"},
    )
    // Not MSAL's cached token.
    expect(native.acquireToken).not.toHaveBeenCalled()
  })

  it("rejects when the person cancels Microsoft's page", async () => {
    const cancelled = Object.assign(new Error("Microsoft sign-in was cancelled"), {code: "ENTRA_CANCELLED"})
    const {provider} = providerSigningIn(async () => Promise.reject(cancelled))
    await expect(provider.confirmSignIn()).rejects.toBe(cancelled)
  })

  it("rejects when another account signs in instead", async () => {
    const {provider} = providerSigningIn(async () => token("employee-2"))
    await expect(provider.confirmSignIn()).rejects.toBeInstanceOf(SignInChangedError)
  })
})

describe("isMicrosoftConsentRequired", () => {
  it("knows a directory that hasn't approved the scopes from Microsoft's error", () => {
    expect(
      isMicrosoftConsentRequired(Object.assign(new Error("needs approval"), {code: "ENTRA_CONSENT_REQUIRED"})),
    ).toBe(true)
    expect(isMicrosoftConsentRequired(new Error("AADSTS65001: The user or administrator has not consented"))).toBe(true)
    expect(isMicrosoftConsentRequired(new Error("AADSTS90094: Admin consent is required"))).toBe(true)
    expect(isMicrosoftConsentRequired(new Error("interaction_required: consent_required"))).toBe(true)
  })

  it("leaves every other failure as it is", () => {
    expect(isMicrosoftConsentRequired(new Error("AADSTS700082: The refresh token has expired"))).toBe(false)
    expect(isMicrosoftConsentRequired(Object.assign(new Error("offline"), {code: "ENTRA_ERROR"}))).toBe(false)
    expect(isMicrosoftConsentRequired(undefined)).toBe(false)
  })
})

describe("DeploymentStore company sign-in", () => {
  it("keeps the company sign-in on the hosted deployment across launches, until Mentra is chosen again", async () => {
    const storage = new MemoryStorage()
    const store = new DeploymentStore(storage)
    await store.beginWorkspaceSelection()

    store.selectCompanySignIn({source: "microsoft", email: "person@company.example"})
    expect(store.isResolved()).toBe(true)
    expect(store.isSelectingWorkspace()).toBe(false)
    expect(store.getActive()).toMatchObject({
      kind: "consumer",
      companySignIn: {source: "microsoft", email: "person@company.example"},
    })

    const relaunched = new DeploymentStore(storage)
    expect(relaunched.isResolved()).toBe(true)
    expect(relaunched.getActive()).toMatchObject({
      kind: "consumer",
      manifest: {deploymentId: "mentra-official"},
      companySignIn: {source: "microsoft", email: "person@company.example"},
    })

    await relaunched.returnToMentra()
    expect(relaunched.getActive()).not.toHaveProperty("companySignIn")
    expect(new DeploymentStore(storage).getActive()).not.toHaveProperty("companySignIn")
  })

  it("drops a saved company sign-in it can't read", () => {
    const storage = new MemoryStorage()
    const store = new DeploymentStore(storage)
    store.selectCompanySignIn({source: "microsoft", email: "person@company.example"})
    ;(storage.value as {companySignIn: unknown}).companySignIn = {source: "google", email: 3}
    expect(new DeploymentStore(storage).getActive()).not.toHaveProperty("companySignIn")
  })
})

describe("a company sign-in Core or Microsoft turns down", () => {
  type Session = {email: string}

  /** The steps, recording the order they ran in. */
  function steps(overrides: Partial<CompanySignInSteps<Session>> = {}) {
    const ran: string[] = []
    const all: CompanySignInSteps<Session> = {
      signInToMicrosoft: async () => {
        ran.push("microsoft")
        return {email: "person@company.example"}
      },
      enter: async () => {
        ran.push("enter")
      },
      signInToCore: async () => {
        ran.push("core")
        return {kind: "signed_in"}
      },
      undo: async () => {
        ran.push("undo")
      },
      forgetMicrosoftAccount: async () => {
        ran.push("forget")
      },
      ...overrides,
    }
    return {ran, steps: all}
  }

  const refusalOf = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) => (error instanceof CompanySignInRefusedError ? error.refusal : error),
    )

  test("Core taking the account signs the person in, with nothing undone", async () => {
    const t = steps()
    await expect(signInWithCompanyAccount(t.steps)).resolves.toEqual({email: "person@company.example"})
    expect(t.ran).toEqual(["microsoft", "enter", "core"])
  })

  test("a directory Core says isn't connected is undone and told as not connected", async () => {
    const t = steps({
      signInToCore: async () => {
        t.ran.push("core")
        return {kind: "refused", code: "unauthorized_client"}
      },
    })
    expect(await refusalOf(signInWithCompanyAccount(t.steps))).toBe("not_connected")
    // The Microsoft account and Engine's session come off the phone before the screen says why.
    expect(t.ran).toEqual(["microsoft", "enter", "core", "undo"])
  })

  test("any other refusal from Core has Microsoft ask again once, then is told as a refusal", async () => {
    const asked: boolean[] = []
    const t = steps({
      signInToMicrosoft: async (askAgain) => {
        asked.push(askAgain)
        return {email: "person@company.example"}
      },
      signInToCore: async () => ({kind: "refused", code: "invalid_grant"}),
    })
    expect(await refusalOf(signInWithCompanyAccount(t.steps))).toBe("refused")
    expect(asked).toEqual([false, true])
    expect(t.ran).toEqual(["enter", "undo", "enter", "undo"])
  })

  test("after deleting their data, a person Microsoft signed in from before is asked again and gets in", async () => {
    let askedAgain = false
    const t = steps({
      signInToMicrosoft: async (askAgain) => {
        askedAgain = askAgain
        return {email: "person@company.example"}
      },
      signInToCore: async () => (askedAgain ? {kind: "signed_in"} : {kind: "refused", code: "invalid_grant"}),
    })
    await expect(signInWithCompanyAccount(t.steps)).resolves.toEqual({email: "person@company.example"})
    expect(t.ran).toEqual(["enter", "undo", "enter"])
  })

  test("Core out of reach lets the person in: the Cloud Client keeps trying", async () => {
    const t = steps({signInToCore: async () => ({kind: "unavailable"})})
    await expect(signInWithCompanyAccount(t.steps)).resolves.toBeDefined()
    expect(t.ran).not.toContain("undo")
  })

  test("a sign-in that could not start is undone and fails as it did", async () => {
    const failure = new Error("engine failed to start")
    const t = steps({
      enter: async () => {
        throw failure
      },
    })
    expect(await refusalOf(signInWithCompanyAccount(t.steps))).toBe(failure)
    expect(t.ran).toEqual(["microsoft", "undo"])
  })

  test("Microsoft refusing a person not assigned to Mentra removes its account and is told as not allowed", async () => {
    const t = steps({
      signInToMicrosoft: async () => {
        throw Object.assign(new Error("AADSTS50105: The signed in user is not assigned to a role"), {
          code: "access_denied",
        })
      },
    })
    expect(await refusalOf(signInWithCompanyAccount(t.steps))).toBe("not_allowed")
    expect(t.ran).toEqual(["forget"])
  })

  test("closing Microsoft's page fails as it did, with nothing to undo", async () => {
    const cancelled = Object.assign(new Error("Microsoft sign-in was cancelled"), {code: "ENTRA_CANCELLED"})
    const t = steps({
      signInToMicrosoft: async () => {
        throw cancelled
      },
    })
    expect(await refusalOf(signInWithCompanyAccount(t.steps))).toBe(cancelled)
    expect(t.ran).toEqual([])
  })

  test("each of Core's refusal codes maps to its screen", () => {
    expect(companyRefusalFromCore("unauthorized_client")).toBe("not_connected")
    expect(companyRefusalFromCore("invalid_grant")).toBe("refused")
    expect(companyRefusalFromCore("invalid_request")).toBe("refused")
    expect(companyRefusalFromMicrosoft(new Error("AADSTS50105: not assigned"))).toBe("not_allowed")
    expect(companyRefusalFromMicrosoft(new Error("network"))).toBeNull()
    expect(companyRefusalFromMicrosoft(null)).toBeNull()
  })

  test("not connected opens discovery's IT screen, the rest the refusal screen", () => {
    const work = {email: "person@company.example", domain: "company.example"}
    expect(companyRefusalRoute("not_connected", work)).toEqual({
      path: "/auth/company-not-connected",
      params: {email: "person@company.example", domain: "company.example"},
    })
    expect(companyRefusalRoute("not_allowed", work)).toEqual({
      path: "/auth/company-refused",
      params: {email: "person@company.example", refusal: "not_allowed"},
    })
  })
})

describe("a company session that ends after sign-in", () => {
  const msal = (code: string, message = "Microsoft authentication failed") => Object.assign(new Error(message), {code})

  test.each([
    [
      "Microsoft needs the person present",
      msal("ENTRA_INTERACTION_REQUIRED"),
      "ENTRA_INTERACTION_REQUIRED",
      "sign_in_again",
    ],
    ["the account is gone from the phone", msal("ENTRA_NO_ACCOUNT"), "ENTRA_NO_ACCOUNT", "sign_in_again"],
    ["the directory withdrew its approval", msal("ENTRA_CONSENT_REQUIRED"), "ENTRA_CONSENT_REQUIRED", "not_connected"],
    [
      "the directory withdrew its approval, said only in the message",
      msal("ENTRA_ERROR", "AADSTS65001: The user or administrator has not consented to use the application."),
      "ENTRA_CONSENT_REQUIRED",
      "not_connected",
    ],
    [
      "the directory deleted Mentra's app",
      msal("unauthorized_client", "AADSTS700016: Application with identifier 'x' was not found in the directory 'y'."),
      "ENTRA_APP_GONE",
      "not_connected",
    ],
    [
      "the directory disabled Mentra's app",
      msal("invalid_grant", "AADSTS7000112: Application 'x' is disabled."),
      "ENTRA_APP_GONE",
      "not_connected",
    ],
    [
      "the person was unassigned",
      msal("invalid_grant", "AADSTS50105: The signed in user is not assigned to a role for the application."),
      "AADSTS50105",
      "not_allowed",
    ],
  ])("%s ends the sign-in", (_why, error, code, end) => {
    expect(microsoftSignInEndedCode(error)).toBe(code)
    expect(companySessionEnd(code)).toBe(end)
  })

  test.each([
    ["no network", msal("device_network_not_available", "Device network connection is not available.")],
    ["a timeout", msal("ENTRA_ERROR", "The request timed out.")],
    ["the broker being busy", msal("broker_bind_service_failed")],
    ["something that isn't an error", "oops"],
  ])("%s is retried, never a reason to sign out", (_why, error) => {
    expect(microsoftSignInEndedCode(error)).toBeNull()
  })

  test("only hosted company sign-in ends: a workspace's Microsoft failure is passed on and retried", () => {
    const ended = msal("ENTRA_INTERACTION_REQUIRED")
    expect(companySessionEndedCode({kind: "consumer"}, ended)).toBe("ENTRA_INTERACTION_REQUIRED")
    expect(companySessionEndedCode({kind: "workspace"}, ended)).toBeNull()
    expect(companySessionEndedCode({kind: "consumer"}, msal("ENTRA_ERROR", "The request timed out."))).toBeNull()
  })

  test("Core's refusals of a renewal say why", () => {
    expect(companySessionEnd("unauthorized_client")).toBe("not_connected")
    expect(companySessionEnd("invalid_grant")).toBe("refused")
    expect(companySessionEnd(null)).toBe("refused")
  })

  test("a sign-in under way is known until it settles, whatever it came to", async () => {
    expect(companySignInUnderway()).toBe(false)
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const pending = signInWithCompanyAccount({
      signInToMicrosoft: async () => ({email: "person@company.example"}),
      enter: async () => {},
      signInToCore: async () => {
        await held
        return {kind: "refused", code: "unauthorized_client"}
      },
      undo: async () => {},
      forgetMicrosoftAccount: async () => {},
    }).catch(() => undefined)
    await Promise.resolve()
    expect(companySignInUnderway()).toBe(true)
    release()
    await pending
    expect(companySignInUnderway()).toBe(false)
  })
})
