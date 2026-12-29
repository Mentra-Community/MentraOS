import {DeploymentResolutionError, normalizeWorkspaceOrigin, resolveDeploymentCandidate} from "./resolver"
import {DeploymentStore, type DeploymentStorage} from "./store"
import {refreshWorkspaceManifest} from "./refresh"
import type {ActiveDeployment, DeploymentManifest, MicrosoftEntraAuthConfig, WorkspaceDeployment} from "./types"
import {MicrosoftEntraDeploymentAuthProvider} from "./auth/MicrosoftEntraDeploymentAuthProvider"
import {microsoftSource} from "./authSources"

const WORKSPACE = "https://mentra.enterprise.example"

/** The fixture's Microsoft source, which every workspace manifest here has. */
function entra(value: Pick<DeploymentManifest, "auth">): MicrosoftEntraAuthConfig {
  const source = microsoftSource(value)
  if (!source) throw new Error("test requires Entra auth")
  return source
}

function manifest(overrides: Partial<DeploymentManifest> = {}): DeploymentManifest {
  return {
    schemaVersion: 1,
    deploymentId: "mentra-enterprise-dev",
    displayName: "Mentra Enterprise Dev",
    branding: {
      logoUrls: {
        light: `${WORKSPACE}/branding/logo-light.png`,
        dark: `${WORKSPACE}/branding/logo-dark.png`,
      },
    },
    services: {coreUrl: WORKSPACE, runtimeUrl: WORKSPACE},
    auth: [
      {
        mode: "microsoft-entra",
        authorityUrl: "https://login.microsoftonline.com/2e7662c0-e826-4928-95b2-60bdd48d5d95",
        clientId: "c84a504c-6caa-4a00-a6a3-9206cad41218",
        sessionScopes: ["api://11111111-2222-4333-8444-555555555555/mentra.session"],
        teamsScopes: [
          "https://auth.msft.communication.azure.com/Teams.ManageCalls",
          "https://auth.msft.communication.azure.com/Teams.ManageChats",
        ],
      },
    ],
    artifacts: {
      mentraLiveOtaManifestUrl: `${WORKSPACE}/artifacts/mentra-live/version.json`,
      sttModelBaseUrl: null,
      ttsModelBaseUrl: null,
    },
    appUpdates: {
      mode: "managed",
      storeUrls: {android: null, ios: null},
      reviewUrls: {android: null, ios: null},
    },
    content: {wallpaperUrls: []},
    links: {
      privacyPolicyUrl: `${WORKSPACE}/privacy`,
      termsOfServiceUrl: `${WORKSPACE}/terms`,
      documentationUrl: `${WORKSPACE}/docs`,
      supportUrl: `${WORKSPACE}/support`,
    },
    systemMiniapps: {approvedPackageNamesOverride: ["com.mentra.settings"]},
    miniapps: {defaults: [], managed: [], configuration: {}},
    glasses: {allowedModelsOverride: ["mentra-live"]},
    features: {
      runtimeRealtimeSession: false,
      managedStreams: true,
      nativeMeetings: true,
      cloudSpeech: false,
      onDeviceSpeech: false,
      navigation: false,
    },
    telemetry: false,
    ...overrides,
  }
}

function response(
  body: string,
  options: {status?: number; url?: string; contentLength?: number; streamed?: boolean} = {},
): Response {
  const status = options.status ?? 200
  const headers = new Headers({"content-type": "application/json"})
  if (options.contentLength !== undefined) headers.set("content-length", String(options.contentLength))
  const encoded = new TextEncoder().encode(body)
  let consumed = false
  return {
    ok: status >= 200 && status < 300,
    status,
    url: options.url ?? `${WORKSPACE}/.well-known/mentra-deployment.json`,
    headers,
    body:
      options.streamed === false
        ? null
        : {
            getReader: () => ({
              read: async () => {
                if (consumed) return {done: true, value: undefined}
                consumed = true
                return {done: false, value: encoded}
              },
              cancel: async () => undefined,
            }),
          },
    text: async () => body,
  } as Response
}

describe("normalizeWorkspaceOrigin", () => {
  it.each([
    "mentra.enterprise.example/",
    "https://mentra.enterprise.example/path/to/a/homepage",
    "https://mentra.enterprise.example/.well-known/mentra-deployment.json",
    "https://mentra.enterprise.example?workspace=example#sign-in",
  ])("normalizes a user-provided organization address %s", (input) => {
    expect(normalizeWorkspaceOrigin(input)).toBe(WORKSPACE)
  })

  it.each([
    "http://mentra.enterprise.example",
    "https://user:password@mentra.enterprise.example",
    "ftp://mentra.enterprise.example",
  ])("rejects unsafe workspace input %s", (input) => {
    expect(() => normalizeWorkspaceOrigin(input)).toThrow(DeploymentResolutionError)
  })
})

describe("resolveDeploymentCandidate", () => {
  it("resolves and validates a customer manifest", async () => {
    const fetch = jest.fn(async () => response(JSON.stringify(manifest())))
    const candidate = await resolveDeploymentCandidate(WORKSPACE, {fetch})

    expect(candidate.workspaceOrigin).toBe(WORKSPACE)
    expect(candidate.manifest.auth.map((source) => source.mode)).toEqual(["microsoft-entra"])
    expect(candidate.manifest.branding?.logoUrls.light).toBe(`${WORKSPACE}/branding/logo-light.png`)
    expect(fetch).toHaveBeenCalledWith(
      `${WORKSPACE}/.well-known/mentra-deployment.json`,
      expect.objectContaining({redirect: "manual"}),
    )
  })

  it("defaults older schema-v1 manifests to no managed userland miniapps", async () => {
    const {miniapps: _managedMiniapps, ...value} = manifest()
    const fetch = jest.fn(async () => response(JSON.stringify(value)))

    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).resolves.toMatchObject({
      manifest: {miniapps: {managed: [], configuration: {}}},
    })
  })

  it("rejects cross-origin Runtime", async () => {
    const fetch = jest.fn(async () =>
      response(
        JSON.stringify(manifest({services: {coreUrl: WORKSPACE, runtimeUrl: "https://runtime.attacker.example"}})),
      ),
    )
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).rejects.toMatchObject({code: "origin-mismatch"})
  })

  it("rejects a workspace without Core", async () => {
    const fetch = jest.fn(async () =>
      response(JSON.stringify(manifest({services: {coreUrl: null, runtimeUrl: WORKSPACE}}))),
    )
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).rejects.toMatchObject({code: "invalid-manifest"})
  })

  it("rejects a cross-origin workspace logo", async () => {
    const fetch = jest.fn(async () =>
      response(
        JSON.stringify(
          manifest({
            branding: {
              logoUrls: {
                light: "https://images.attacker.example/logo.png",
                dark: `${WORKSPACE}/branding/logo-dark.png`,
              },
            },
          }),
        ),
      ),
    )
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).rejects.toMatchObject({code: "origin-mismatch"})
  })

  it("accepts same-origin manifest-managed userland miniapps", async () => {
    const value = manifest({
      miniapps: {
        defaults: [],
        managed: [
          {
            packageName: "com.example.remoteassist",
            version: "1.2.0",
            bundleUrl: `${WORKSPACE}/miniapps/remote-assist-1.2.0.zip`,
            sha256: "a".repeat(64),
          },
        ],
        configuration: {},
      },
    })
    const fetch = jest.fn(async () => response(JSON.stringify(value)))

    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).resolves.toMatchObject({manifest: value})
  })

  it("accepts package-scoped miniapp configuration for an approved package", async () => {
    const value = manifest({
      systemMiniapps: {approvedPackageNamesOverride: ["com.mentra.settings"]},
      miniapps: {
        defaults: [],
        managed: [],
        configuration: {
          "com.mentra.settings": {backendUrl: `${WORKSPACE}/settings-api`},
        },
      },
    })
    const fetch = jest.fn(async () => response(JSON.stringify(value)))

    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).resolves.toMatchObject({manifest: value})
  })

  it("rejects miniapp configuration for a package the deployment does not approve", async () => {
    const fetch = jest.fn(async () =>
      response(
        JSON.stringify(
          manifest({
            systemMiniapps: {approvedPackageNamesOverride: ["com.mentra.settings"]},
            miniapps: {
              defaults: [],
              managed: [],
              configuration: {
                "com.example.unapproved": {backendUrl: `${WORKSPACE}/unapproved-api`},
              },
            },
          }),
        ),
      ),
    )

    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).rejects.toMatchObject({code: "invalid-manifest"})
  })

  it("rejects oversized miniapp configuration values", async () => {
    const fetch = jest.fn(async () =>
      response(
        JSON.stringify(
          manifest({
            systemMiniapps: {approvedPackageNamesOverride: ["com.mentra.settings"]},
            miniapps: {
              defaults: [],
              managed: [],
              configuration: {
                "com.mentra.settings": {backendUrl: "x".repeat(2_049)},
              },
            },
          }),
        ),
      ),
    )

    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).rejects.toMatchObject({code: "invalid-manifest"})
  })

  it("keeps a miniapp configuration value of a type other than string for the engine to check", async () => {
    const modes = [{name: "DVI", photos: "auto"}]
    const fetch = jest.fn(async () =>
      response(
        JSON.stringify(
          manifest({
            systemMiniapps: {approvedPackageNamesOverride: ["com.mentra.settings"]},
            miniapps: {defaults: [], managed: [], configuration: {"com.mentra.settings": {modes}}},
          }),
        ),
      ),
    )

    const candidate = await resolveDeploymentCandidate(WORKSPACE, {fetch})
    expect(candidate.manifest.miniapps.configuration["com.mentra.settings"]).toEqual({modes})
  })

  it("rejects cross-origin, duplicate, and SYSTEM-overlapping managed miniapps", async () => {
    const entry = {
      packageName: "com.example.remoteassist",
      version: "1.2.0",
      bundleUrl: `${WORKSPACE}/miniapps/remote-assist-1.2.0.zip`,
      sha256: "a".repeat(64),
    }
    const crossOriginFetch = jest.fn(async () =>
      response(
        JSON.stringify(
          manifest({
            miniapps: {
              defaults: [],
              managed: [{...entry, bundleUrl: "https://attacker.example/miniapp.zip"}],
              configuration: {},
            },
          }),
        ),
      ),
    )
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch: crossOriginFetch})).rejects.toMatchObject({
      code: "origin-mismatch",
    })

    const duplicateFetch = jest.fn(async () =>
      response(JSON.stringify(manifest({miniapps: {defaults: [], managed: [entry, {...entry}], configuration: {}}}))),
    )
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch: duplicateFetch})).rejects.toMatchObject({
      code: "invalid-manifest",
    })

    const overlapFetch = jest.fn(async () =>
      response(
        JSON.stringify(
          manifest({
            systemMiniapps: {approvedPackageNamesOverride: ["com.example.remoteassist"]},
            miniapps: {defaults: [], managed: [entry], configuration: {}},
          }),
        ),
      ),
    )
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch: overlapFetch})).rejects.toMatchObject({
      code: "invalid-manifest",
    })
  })

  it("rejects managed replacement of a built-in SYSTEM package even with a null system allowlist", async () => {
    const fetch = jest.fn(async () =>
      response(
        JSON.stringify(
          manifest({
            systemMiniapps: {approvedPackageNamesOverride: null},
            miniapps: {
              defaults: [],
              managed: [
                {
                  packageName: "com.mentra.settings",
                  version: "1.2.0",
                  bundleUrl: `${WORKSPACE}/miniapps/settings-1.2.0.zip`,
                  sha256: "a".repeat(64),
                },
              ],
              configuration: {},
            },
          }),
        ),
      ),
    )
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).rejects.toMatchObject({code: "invalid-manifest"})
  })

  it.each(["v1.2.3", "1.2", "1.2.3-01"])("rejects non-canonical managed version %s", async (version) => {
    const value = manifest({
      miniapps: {
        defaults: [],
        managed: [
          {
            packageName: "com.example.remoteassist",
            version,
            bundleUrl: `${WORKSPACE}/miniapps/remote-assist.zip`,
            sha256: "a".repeat(64),
          },
        ],
        configuration: {},
      },
    })
    await expect(
      resolveDeploymentCandidate(WORKSPACE, {fetch: async () => response(JSON.stringify(value))}),
    ).rejects.toMatchObject({
      code: "invalid-manifest",
    })
  })

  it("rejects query-bearing Core and Runtime base URLs", async () => {
    const value = manifest({services: {coreUrl: `${WORKSPACE}?core=1`, runtimeUrl: WORKSPACE}})
    await expect(
      resolveDeploymentCandidate(WORKSPACE, {fetch: async () => response(JSON.stringify(value))}),
    ).rejects.toMatchObject({
      code: "invalid-manifest",
    })
  })

  it("rejects redirects and oversized responses", async () => {
    const redirectFetch = jest.fn(async () => response("", {status: 302}))
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch: redirectFetch})).rejects.toMatchObject({
      code: "redirect",
    })

    const largeFetch = jest.fn(async () => response("{}", {contentLength: 500_000}))
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch: largeFetch})).rejects.toMatchObject({
      code: "response-too-large",
    })

    const streamedLargeFetch = jest.fn(async () => response("x".repeat(300_000)))
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch: streamedLargeFetch})).rejects.toMatchObject({
      code: "response-too-large",
    })
  })

  it("fails closed when a custom fetch does not expose a streaming body", async () => {
    const unstreamed = response(JSON.stringify(manifest()), {streamed: false})
    unstreamed.text = jest.fn()
    const fetch = jest.fn(async () => unstreamed)

    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).rejects.toMatchObject({
      code: "invalid-manifest",
    })
    expect(unstreamed.text).not.toHaveBeenCalled()
  })

  it("rejects malformed UTF-8 before parsing the manifest", async () => {
    const malformed = response("")
    Object.defineProperty(malformed, "body", {
      value: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([0xc3, 0x28]))
          controller.close()
        },
      }),
    })
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch: async () => malformed})).rejects.toMatchObject({
      code: "invalid-manifest",
      message: "Organization manifest body is not valid UTF-8.",
    })
  })

  it("requires an exact Entra tenant authority", async () => {
    const fetch = jest.fn(async () =>
      response(
        JSON.stringify(
          manifest({
            auth: [
              {
                mode: "microsoft-entra",
                authorityUrl: "https://login.microsoftonline.com/organizations",
                clientId: "c84a504c-6caa-4a00-a6a3-9206cad41218",
                sessionScopes: ["api://11111111-2222-4333-8444-555555555555/mentra.session"],
                teamsScopes: [],
              },
            ],
          }),
        ),
      ),
    )
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).rejects.toMatchObject({code: "invalid-manifest"})
  })

  it("rejects workspace auth modes not implemented by this release", async () => {
    const fetch = jest.fn(async () => response(JSON.stringify(manifest({auth: [{mode: "mentra-account"}]}))))
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).rejects.toMatchObject({code: "invalid-manifest"})
  })

  it("reads a schema-v1 manifest's single sign-in source as a list of one", async () => {
    const {auth, ...rest} = manifest()
    const fetch = jest.fn(async () => response(JSON.stringify({...rest, auth: auth[0]})))
    const candidate = await resolveDeploymentCandidate(WORKSPACE, {fetch})
    expect(candidate.manifest.auth).toEqual(auth)
  })

  it("allows a workspace one sign-in source only, its own tenant", async () => {
    const {auth} = manifest()
    const fetch = jest.fn(async () => response(JSON.stringify(manifest({auth: [{mode: "mentra-account"}, ...auth]}))))
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).rejects.toMatchObject({code: "invalid-manifest"})
  })

  it("accepts only Microsoft Graph's directory scopes for the work directory", async () => {
    const value = manifest()
    entra(value).directoryScopes = ["https://graph.microsoft.com/People.Read", "https://graph.microsoft.com/Mail.Read"]
    const fetch = jest.fn(async () => response(JSON.stringify(value)))
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).rejects.toMatchObject({code: "invalid-manifest"})

    entra(value).directoryScopes = ["https://graph.microsoft.com/People.Read"]
    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).resolves.toBeDefined()
  })

  it("requires the fixed ACS Teams scope pair for native meetings", async () => {
    const value = manifest()
    entra(value).teamsScopes = ["https://auth.msft.communication.azure.com/Teams.ManageCalls"]
    const fetch = jest.fn(async () => response(JSON.stringify(value)))

    await expect(resolveDeploymentCandidate(WORKSPACE, {fetch})).rejects.toMatchObject({code: "invalid-manifest"})
  })
})

class MemoryDeploymentStorage implements DeploymentStorage {
  value: ActiveDeployment | null = null

  load(): unknown | null {
    return this.value
  }

  save(value: ActiveDeployment): void {
    this.value = value
  }

  remove(): void {
    this.value = null
  }
}

describe("DeploymentStore", () => {
  it("starts unresolved and persists an explicit Mentra or workspace selection", async () => {
    const persistence = new MemoryDeploymentStorage()
    const store = new DeploymentStore(persistence)
    expect(store.getActive()).toMatchObject({
      kind: "consumer",
      source: "embedded",
      manifest: {deploymentId: "mentra-official"},
    })
    expect(store.isResolved()).toBe(false)
    expect(store.isTelemetryAllowed()).toBe(false)

    await store.activate({
      workspaceOrigin: WORKSPACE,
      manifestUrl: `${WORKSPACE}/.well-known/mentra-deployment.json`,
      manifest: manifest(),
    })
    expect(new DeploymentStore(persistence).getActive()).toMatchObject({
      kind: "workspace",
      workspaceOrigin: WORKSPACE,
    })
    expect(store.isTelemetryAllowed()).toBe(false)

    await store.returnToMentra()
    expect(store.getActive()).toMatchObject({
      kind: "consumer",
      source: "embedded",
      manifest: {deploymentId: "mentra-official"},
    })
    expect(store.isResolved()).toBe(true)
    expect(store.isTelemetryAllowed()).toBe(true)
    expect(new DeploymentStore(persistence).isResolved()).toBe(true)

    await store.clearSelection()
    expect(store.isResolved()).toBe(false)
    expect(store.isTelemetryAllowed()).toBe(false)
  })

  it("fails closed to consumer for malformed persisted data", () => {
    const persistence = new MemoryDeploymentStorage()
    persistence.value = {kind: "workspace"} as WorkspaceDeployment
    expect(new DeploymentStore(persistence).getActive()).toMatchObject({
      kind: "consumer",
      source: "embedded",
      manifest: {deploymentId: "mentra-official"},
    })
    expect(new DeploymentStore(persistence).isResolved()).toBe(false)
  })

  it("fails closed when a persisted manifest violates cross-field validation", () => {
    const persistence = new MemoryDeploymentStorage()
    persistence.value = {
      kind: "workspace",
      source: "manual",
      workspaceOrigin: WORKSPACE,
      manifestUrl: `${WORKSPACE}/.well-known/mentra-deployment.json`,
      manifest: manifest({services: {coreUrl: WORKSPACE, runtimeUrl: "https://attacker.example"}}),
      activatedAt: new Date().toISOString(),
    }
    const store = new DeploymentStore(persistence)
    expect(store.getActive()).toMatchObject({
      kind: "consumer",
      source: "embedded",
      manifest: {deploymentId: "mentra-official"},
    })
    expect(store.isResolved()).toBe(false)
  })
})

describe("MicrosoftEntraDeploymentAuthProvider", () => {
  it("uses the manifest scopes and returns a deployment-scoped identity", async () => {
    const runtimeToken = {
      accountId: "account-1",
      subject: "employee-1",
      tenantId: "tenant-1",
      username: "employee@example.com",
      displayName: "Employee One",
      accessToken: "runtime-token",
      expiresAt: Date.now() + 60_000,
      scopes: ["mentra.session"],
    }
    const native = {
      getAccount: jest.fn(async () => runtimeToken),
      signIn: jest.fn(async () => runtimeToken),
      acquireToken: jest.fn(async (_configuration: unknown, scopes: string[]) => ({
        ...runtimeToken,
        accessToken: scopes.some((scope) => scope.endsWith("/Teams.ManageCalls")) ? "teams-token" : "runtime-token",
        scopes,
      })),
      signOut: jest.fn(async () => {}),
    }
    const deployment: WorkspaceDeployment = {
      kind: "workspace",
      source: "manual",
      workspaceOrigin: WORKSPACE,
      manifestUrl: `${WORKSPACE}/.well-known/mentra-deployment.json`,
      manifest: manifest(),
      activatedAt: new Date().toISOString(),
    }
    const provider = new MicrosoftEntraDeploymentAuthProvider(deployment, native)
    const auth = entra(deployment.manifest)

    const session = await provider.signIn()
    expect(native.signIn).toHaveBeenCalledWith(
      expect.objectContaining({clientId: auth.clientId}),
      auth.sessionScopes,
      {},
    )
    expect(session.identity).toMatchObject({
      deploymentId: deployment.manifest.deploymentId,
      subject: "employee-1",
      email: "employee@example.com",
    })

    await expect(provider.getAccessToken({scopes: auth.teamsScopes})).resolves.toBe("teams-token")
    expect(native.acquireToken).toHaveBeenCalledWith(expect.any(Object), auth.teamsScopes, undefined)

    await expect(provider.getAccessToken({scopes: ["api://attacker.example/admin"]})).rejects.toThrow("not declared")
    // No directory scopes declared: no Graph token, so no directory search.
    await expect(provider.getAccessToken({scopes: ["https://graph.microsoft.com/People.Read"]})).rejects.toThrow(
      "not declared",
    )
  })

  it("mints a Graph token for the declared directory scopes only", async () => {
    const native = {
      getAccount: jest.fn(async () => null),
      signIn: jest.fn(),
      acquireToken: jest.fn(async (_configuration: unknown, scopes: string[]) => ({accessToken: "graph", scopes})),
      signOut: jest.fn(async () => {}),
    } as unknown as ConstructorParameters<typeof MicrosoftEntraDeploymentAuthProvider>[1]
    const value = manifest()
    const directoryScopes = ["https://graph.microsoft.com/People.Read", "https://graph.microsoft.com/Presence.Read.All"]
    entra(value).directoryScopes = directoryScopes
    const deployment: WorkspaceDeployment = {
      kind: "workspace",
      source: "manual",
      workspaceOrigin: WORKSPACE,
      manifestUrl: `${WORKSPACE}/.well-known/mentra-deployment.json`,
      manifest: value,
      activatedAt: new Date().toISOString(),
    }
    const provider = new MicrosoftEntraDeploymentAuthProvider(deployment, native)
    await expect(provider.getAccessToken({scopes: directoryScopes})).resolves.toBe("graph")
    await expect(
      provider.getAccessToken({scopes: [...directoryScopes, "https://graph.microsoft.com/Mail.Read"]}),
    ).rejects.toThrow("not declared")
  })

  it("refuses Teams tokens when the workspace disables native meetings", async () => {
    const acquireToken = jest.fn(async () => {
      throw new Error("must not reach MSAL")
    })
    const native = {
      getAccount: jest.fn(async () => null),
      signIn: jest.fn(),
      acquireToken,
      signOut: jest.fn(async () => {}),
    } as unknown as ConstructorParameters<typeof MicrosoftEntraDeploymentAuthProvider>[1]
    const value = manifest()
    value.features = {...value.features, nativeMeetings: false}
    const deployment: WorkspaceDeployment = {
      kind: "workspace",
      source: "manual",
      workspaceOrigin: WORKSPACE,
      manifestUrl: `${WORKSPACE}/.well-known/mentra-deployment.json`,
      manifest: value,
      activatedAt: new Date().toISOString(),
    }
    const provider = new MicrosoftEntraDeploymentAuthProvider(deployment, native)
    await expect(provider.getAccessToken({scopes: entra(value).teamsScopes})).rejects.toThrow(
      "Native meetings are disabled by this deployment",
    )
    expect(acquireToken).not.toHaveBeenCalled()
  })

  it("ends the local session when MSAL cannot clear its cache", async () => {
    const native = {
      getAccount: jest.fn(async () => null),
      signIn: jest.fn(),
      acquireToken: jest.fn(),
      signOut: jest.fn(async () => {
        throw new Error("keychain unavailable")
      }),
    } as unknown as ConstructorParameters<typeof MicrosoftEntraDeploymentAuthProvider>[1]
    const deployment: WorkspaceDeployment = {
      kind: "workspace",
      source: "manual",
      workspaceOrigin: WORKSPACE,
      manifestUrl: `${WORKSPACE}/.well-known/mentra-deployment.json`,
      manifest: manifest(),
      activatedAt: new Date().toISOString(),
    }
    const provider = new MicrosoftEntraDeploymentAuthProvider(deployment, native)
    const listener = jest.fn()
    provider.onStateChange(listener)

    await expect(provider.signOut()).rejects.toThrow("keychain unavailable")
    expect(listener).toHaveBeenCalledWith(null)
  })
})

describe("workspace manifest refresh", () => {
  const enterprise = {
    packageName: "com.mentra.enterprise",
    version: "0.1.11",
    bundleUrl: `${WORKSPACE}/miniapps/com.mentra.enterprise-0.1.11.zip`,
    sha256: "a".repeat(64),
  }
  const withEnterprise = (overrides: Partial<DeploymentManifest> = {}) =>
    manifest({miniapps: {defaults: [], managed: [enterprise], configuration: {}}, ...overrides})
  const navigationOn = {...manifest().features, navigation: true}

  class CountingStorage extends MemoryDeploymentStorage {
    saves = 0
    failSaves = false
    override save(value: ActiveDeployment): void {
      if (this.failSaves) throw new Error("storage unavailable")
      this.saves += 1
      super.save(value)
    }
  }

  async function signedIn({running = false} = {}) {
    const persistence = new CountingStorage()
    const store = new DeploymentStore(persistence)
    const deployment = await store.activate({
      workspaceOrigin: WORKSPACE,
      manifestUrl: `${WORKSPACE}/.well-known/mentra-deployment.json`,
      manifest: manifest(),
    })
    persistence.saves = 0
    return {persistence, store, deployment, reconcile: jest.fn(), isRunning: () => running}
  }

  const candidate = (next: DeploymentManifest) => ({
    workspaceOrigin: WORKSPACE,
    manifestUrl: `${WORKSPACE}/.well-known/mentra-deployment.json`,
    manifest: next,
  })
  const nextStart = (persistence: DeploymentStorage) => new DeploymentStore(persistence).getActive().manifest

  it("applies the whole manifest at launch, before Engine starts, without a new sign-in", async () => {
    const {persistence, store, deployment, reconcile, isRunning} = await signedIn()
    const seen: ActiveDeployment[] = []
    store.subscribe((next) => seen.push(next))
    const resolve = jest.fn(async () => candidate(withEnterprise({features: navigationOn})))

    await expect(refreshWorkspaceManifest({isRunning, reconcile, store, resolve})).resolves.toBe("updated")

    expect(resolve).toHaveBeenCalledWith(WORKSPACE)
    expect(store.getActive()).toMatchObject({kind: "workspace", activatedAt: deployment.activatedAt})
    expect(store.getActive().manifest.miniapps.managed).toEqual([enterprise])
    expect(store.getActive().manifest.features.navigation).toBe(true)
    expect(seen).toHaveLength(1)
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(nextStart(persistence).miniapps.managed).toEqual([enterprise])
  })

  it("gives a running session the new miniapps now and its other changes at the next start", async () => {
    const {persistence, store, reconcile, isRunning} = await signedIn({running: true})
    const resolve = async () => candidate(withEnterprise({displayName: "Acme Field", features: navigationOn}))

    await expect(refreshWorkspaceManifest({isRunning, reconcile, store, resolve})).resolves.toBe("updated")

    // Feature switches were set up when Engine started, so they wait for the next start.
    expect(store.getActive().manifest).toMatchObject({
      displayName: "Acme Field",
      miniapps: {managed: [enterprise]},
      features: {navigation: false},
    })
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(nextStart(persistence)).toMatchObject({displayName: "Acme Field", features: {navigation: true}})
  })

  it("saves a change a running session can't apply for the next start, and only once", async () => {
    const {persistence, store, deployment, reconcile, isRunning} = await signedIn({running: true})
    const resolve = async () => candidate(manifest({features: navigationOn}))

    await expect(refreshWorkspaceManifest({isRunning, reconcile, store, resolve})).resolves.toBe("saved-for-next-start")
    expect(store.getActive()).toBe(deployment)
    expect(nextStart(persistence).features.navigation).toBe(true)

    await expect(refreshWorkspaceManifest({isRunning, reconcile, store, resolve})).resolves.toBe("unchanged")
    expect(persistence.saves).toBe(1)
    // Each launch still reconciles the running session's miniapps.
    expect(reconcile).toHaveBeenCalledTimes(2)
  })

  it("retries a running session's reconciliation for an unchanged manifest, whatever its key order", async () => {
    const {persistence, store, deployment, reconcile, isRunning} = await signedIn()
    const copy = JSON.parse(JSON.stringify(deployment.manifest)) as Record<string, unknown>
    const same = Object.fromEntries(Object.entries(copy).reverse()) as unknown as DeploymentManifest
    await expect(
      refreshWorkspaceManifest({isRunning, reconcile, store, resolve: async () => candidate(same)}),
    ).resolves.toBe("unchanged")
    expect(store.getActive()).toBe(deployment)
    expect(persistence.saves).toBe(0)
    // An earlier reconciliation may have failed (a download, say) after the manifest was saved.
    expect(reconcile).toHaveBeenCalledTimes(1)
  })

  it("keeps the session when an administrator only reorders the sign-in scopes", async () => {
    const {store, reconcile, isRunning} = await signedIn()
    const auth = entra(manifest())
    const reordered = withEnterprise({auth: [{...auth, teamsScopes: [...auth.teamsScopes].reverse()}]})
    await expect(
      refreshWorkspaceManifest({isRunning, reconcile, store, resolve: async () => candidate(reordered)}),
    ).resolves.toBe("updated")
    expect(store.getActive().manifest.miniapps.managed).toEqual([enterprise])
  })

  it.each([
    ["deployment", {deploymentId: "another-deployment"}],
    ["Core", {services: {coreUrl: "https://core.enterprise.example", runtimeUrl: WORKSPACE}}],
    ["Runtime", {services: {coreUrl: WORKSPACE, runtimeUrl: "https://runtime.enterprise.example"}}],
    [
      "sign-in app",
      {
        auth: [{...entra(manifest()), clientId: "00000000-0000-4000-8000-000000000000"}],
      },
    ],
  ])("keeps the saved manifest when the %s changes, since the session belongs to it", async (_, change) => {
    const {persistence, store, deployment, reconcile, isRunning} = await signedIn()
    const outcome = await refreshWorkspaceManifest({
      isRunning,
      reconcile,
      store,
      resolve: async () => candidate(withEnterprise(change)),
    })
    expect(outcome).toBe("sign-in-changed")
    expect(store.getActive()).toBe(deployment)
    expect(persistence.saves).toBe(0)
    expect(reconcile).not.toHaveBeenCalled()
  })

  it("starts with the saved manifest when the workspace can't be reached or storage fails", async () => {
    const {persistence, store, deployment, reconcile, isRunning} = await signedIn()
    const unreachable = async () => {
      throw new DeploymentResolutionError("Workspace manifest request failed.", "network")
    }
    await expect(refreshWorkspaceManifest({isRunning, reconcile, store, resolve: unreachable})).resolves.toBe(
      "unavailable",
    )
    persistence.failSaves = true
    await expect(
      refreshWorkspaceManifest({isRunning, reconcile, store, resolve: async () => candidate(withEnterprise())}),
    ).resolves.toBe("unavailable")
    expect(store.getActive()).toBe(deployment)
    expect(reconcile).not.toHaveBeenCalled()
  })

  it("keeps the adopted manifest when the running session can't apply it", async () => {
    const {persistence, store, isRunning} = await signedIn({running: true})
    const reconcile = jest.fn(async () => {
      throw new Error("MANTLE: initialization cancelled by cleanup")
    })
    await expect(
      refreshWorkspaceManifest({isRunning, reconcile, store, resolve: async () => candidate(withEnterprise())}),
    ).resolves.toBe("updated")
    expect(nextStart(persistence).miniapps.managed).toEqual([enterprise])
  })

  it("applies a slow manifest when it arrives instead of holding up launch", async () => {
    let running = false
    const {store, reconcile} = await signedIn()
    let respond: (value: ReturnType<typeof candidate>) => void = () => {}
    const slow = new Promise<ReturnType<typeof candidate>>((done) => (respond = done))
    const outcome = await refreshWorkspaceManifest({
      isRunning: () => running,
      reconcile,
      store,
      resolve: () => slow,
      waitMs: 1,
    })
    expect(outcome).toBe("finishing-in-background")
    // Launch went ahead and started Engine from the saved manifest.
    running = true
    respond(candidate(withEnterprise({features: navigationOn})))
    await slow
    await new Promise((done) => setTimeout(done, 0))
    expect(store.getActive().manifest.miniapps.managed).toEqual([enterprise])
    expect(store.getActive().manifest.features.navigation).toBe(false)
    expect(reconcile).toHaveBeenCalledTimes(1)
  })

  it("ignores a refresh for a selection the user has since left", async () => {
    const {store, deployment} = await signedIn()
    const revision = store.currentRevision()
    await store.returnToMentra()
    expect(store.adoptRefreshedManifest(deployment, withEnterprise(), {running: false, revision})).toBe("superseded")
    expect(store.getActive().kind).toBe("consumer")
  })

  it("never lets a slower, older refresh overwrite a newer saved manifest", async () => {
    const {persistence, store, reconcile, isRunning} = await signedIn({running: true})
    let respondOld: (value: ReturnType<typeof candidate>) => void = () => {}
    const older = refreshWorkspaceManifest({
      isRunning,
      reconcile,
      store,
      resolve: () => new Promise((done) => (respondOld = done)),
      waitMs: 1,
    })
    await expect(older).resolves.toBe("finishing-in-background")
    // A foreground check saves a change that waits for the next start.
    await expect(
      refreshWorkspaceManifest({
        isRunning,
        reconcile,
        store,
        resolve: async () => candidate(manifest({features: navigationOn})),
      }),
    ).resolves.toBe("saved-for-next-start")

    respondOld(candidate(manifest()))
    await new Promise((done) => setTimeout(done, 0))
    expect(nextStart(persistence).features.navigation).toBe(true)
  })

  it("does nothing for Mentra's own deployment", async () => {
    const store = new DeploymentStore(new MemoryDeploymentStorage())
    const resolve = jest.fn()
    await expect(
      refreshWorkspaceManifest({isRunning: () => false, reconcile: jest.fn(), store, resolve}),
    ).resolves.toBe("not-workspace")
    expect(resolve).not.toHaveBeenCalled()
  })
})
