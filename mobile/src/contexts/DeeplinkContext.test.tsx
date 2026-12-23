import {act, fireEvent, render} from "@testing-library/react-native"
import * as Linking from "expo-linking"

import {DeeplinkProvider, useDeeplink} from "./DeeplinkContext"

const mockSetSplashEnabled = jest.fn()
const mockReplaceAll = jest.fn()
const mockReplace = jest.fn()
const mockCompleteOAuthHandoff = jest.fn()
const mockPush = jest.fn()
const mockSetPendingRoute = jest.fn()
const mockGetSession = jest.fn()
const mockIncidentRequest = jest.fn()
const mockLoadAuthoringMiniapp = jest.fn()
const mockPublishPermissionStatus = jest.fn()
const mockRequestAttendedPermissions = jest.fn()
jest.mock("@/services/attendedPermissionRequest", () => ({
  requestAttendedPermissions: (...args: unknown[]) => mockRequestAttendedPermissions(...args),
}))
jest.mock("@/services/permissionStatusRequest", () => ({
  publishPermissionStatusRequest: (...args: unknown[]) => mockPublishPermissionStatus(...args),
}))
jest.mock("@/services/miniapps/loadAuthoringMiniapp", () => ({
  loadAuthoringMiniapp: (...args: unknown[]) => mockLoadAuthoringMiniapp(...args),
}))
const mockStartMiniappInstallFromLink = jest.fn()
const mockToastShow = jest.fn()
const mockToastHide = jest.fn()
jest.mock("react-native-toast-message", () => ({
  __esModule: true,
  default: {show: (...args: unknown[]) => mockToastShow(...args), hide: () => mockToastHide()},
}))
jest.mock("@/services/miniapps/miniappInstallFlow", () => ({
  startMiniappInstallFromLink: (...args: unknown[]) => mockStartMiniappInstallFromLink(...args),
}))

jest.mock("@/components/diagnostics/IncidentReportRequest", () => ({
  __esModule: true,
  default: (props: unknown) => {
    mockIncidentRequest(props)
    const {Pressable} = require("react-native")
    return <Pressable testID="incident-report-done" onPress={(props as {onDismiss: () => void}).onDismiss} />
  },
}))
const mockCompleteSignupVerification = jest.fn()
const mockUpdateSessionWithTokens = jest.fn()
const mockConfirmLinkSignIn = jest.fn()
jest.mock("@/utils/auth/confirmLinkSignIn", () => ({
  confirmLinkSignIn: (...args: unknown[]) => mockConfirmLinkSignIn(...args),
}))
let mockPendingRoute: string | null = null

jest.mock("expo-linking", () => ({
  addEventListener: jest.fn(() => ({remove: jest.fn()})),
  getInitialURL: jest.fn(async () => null),
}))
jest.mock("expo-web-browser", () => ({dismissBrowser: jest.fn()}))
const mockMiniappsList = jest.fn((): Array<{packageName: string; name: string}> => [])
const mockMiniappsStart = jest.fn()
const mockSetForeground = jest.fn()
jest.mock("@mentra/engine", () => ({
  BgTimer: {setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay)},
  engine: {
    miniapps: {
      list: () => mockMiniappsList(),
      start: (...args: unknown[]) => mockMiniappsStart(...args),
      setForeground: (...args: unknown[]) => mockSetForeground(...args),
    },
  },
}))
jest.mock("@/contexts/SplashLoaderProvider", () => ({
  useSplashLoader: () => ({setSplashEnabled: mockSetSplashEnabled}),
}))
jest.mock("@/stores/navigation", () => ({
  useNavigationStore: {
    getState: () => ({
      replaceAll: mockReplaceAll,
      replace: mockReplace,
      setAnimation: jest.fn(),
      push: mockPush,
      setPendingRoute: mockSetPendingRoute,
      getPendingRoute: () => mockPendingRoute,
    }),
  },
}))
jest.mock("@/utils/auth/authClient", () => ({
  __esModule: true,
  default: {
    getSession: (...args: unknown[]) => mockGetSession(...args),
    completeOAuthHandoff: (...args: unknown[]) => mockCompleteOAuthHandoff(...args),
    completeSignupVerification: (...args: unknown[]) => mockCompleteSignupVerification(...args),
    // Retired: a link must never hand the app a session. Kept on the mock only to prove nothing calls it.
    updateSessionWithTokens: (...args: unknown[]) => mockUpdateSessionWithTokens(...args),
  },
}))

const mockMicrosoftGetSession = jest.fn()
let mockCompanySignIn = false
jest.mock("@/services/deployment/store", () => ({deploymentStore: {getActive: () => ({kind: "consumer"})}}))
jest.mock("@/services/deployment/auth", () => ({
  microsoftSignInProvider: () => (mockCompanySignIn ? {getSession: () => mockMicrosoftGetSession()} : null),
}))

let processUrl: ReturnType<typeof useDeeplink>["processUrl"]
function Probe() {
  processUrl = useDeeplink().processUrl
  return null
}

const callback = "com.mentra://auth/callback?code=test-handoff&state=test-state"

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  mockCompleteOAuthHandoff.mockResolvedValue({is_error: () => false})
  mockGetSession.mockResolvedValue({is_error: () => false, value: {token: undefined}})
  mockCompleteSignupVerification.mockResolvedValue({is_error: () => false, value: "signed_in"})
  mockRequestAttendedPermissions.mockResolvedValue({requestId: "batch-1"})
  mockPendingRoute = null
  mockCompanySignIn = false
  mockSetPendingRoute.mockImplementation((url: string) => {
    mockPendingRoute = url
  })
  jest.mocked(Linking.getInitialURL).mockResolvedValue(null)
})

afterEach(() => jest.useRealTimers())

it.each(["", "#", "#_=_"])("completes a warm OAuth callback with suffix %j without a timer", async (suffix) => {
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )

  await act(async () => {
    await processUrl(callback + suffix)
  })

  expect(mockCompleteOAuthHandoff).toHaveBeenCalledWith({code: "test-handoff", state: "test-state"})
  expect(mockReplaceAll).toHaveBeenCalledWith("/")
  expect(mockSetSplashEnabled).toHaveBeenLastCalledWith(false)
})

it("does not exchange the same native/session callback twice across a provider render", async () => {
  const tree = render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  await act(async () => {
    await processUrl(callback)
  })
  tree.rerender(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  await act(async () => {
    await processUrl(callback)
  })

  expect(mockCompleteOAuthHandoff).toHaveBeenCalledTimes(1)
})

it("clears the splash when an asynchronous callback handler throws", async () => {
  mockCompleteOAuthHandoff.mockRejectedValue(new Error("unexpected completion failure"))
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  await act(async () => {
    await processUrl(callback)
  })

  expect(mockCompleteOAuthHandoff).toHaveBeenCalledTimes(1)
  expect(mockSetSplashEnabled).toHaveBeenLastCalledWith(false)
})

it("removes its native URL subscription on unmount", () => {
  const tree = render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  const subscription = jest.mocked(Linking.addEventListener).mock.results[0].value
  tree.unmount()
  expect(subscription.remove).toHaveBeenCalledTimes(1)
})

const incidentUrl =
  "com.mentra://test/submit-incident-report?alert_id=run-1&failure_code=ota_failed&failure_message=failed%20%26%20stopped"

it("handles passive permission status without auth, modal, or navigation", async () => {
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  const url = "com.mentra://test/permissions?request_id=read-1"
  await act(async () => {
    await processUrl(url)
  })
  expect(mockPublishPermissionStatus).toHaveBeenCalledWith(url)
  expect(mockGetSession).not.toHaveBeenCalled()
  expect(mockIncidentRequest).not.toHaveBeenCalled()
  expect(mockSetPendingRoute).not.toHaveBeenCalled()
  expect(mockPush).not.toHaveBeenCalled()
  expect(mockReplace).not.toHaveBeenCalled()
  expect(mockReplaceAll).not.toHaveBeenCalled()
  expect(mockSetSplashEnabled).not.toHaveBeenCalled()
})

it.each(["success", "failure"])("a pending passive status %s never changes the splash overlay", async (outcome) => {
  let complete!: () => void
  let refuse!: (error: Error) => void
  mockPublishPermissionStatus.mockImplementationOnce(
    () =>
      new Promise<void>((resolve, reject) => {
        complete = resolve
        refuse = reject
      }),
  )
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  let pending!: Promise<void>
  await act(async () => {
    pending = processUrl("com.mentra://test/permissions?request_id=pending-read")
    await Promise.resolve()
  })
  expect(mockPublishPermissionStatus).toHaveBeenCalledTimes(1)
  expect(mockSetSplashEnabled).not.toHaveBeenCalled()
  await act(async () => {
    if (outcome === "success") complete()
    else refuse(new Error("native status unavailable"))
    await pending
  })
  expect(mockSetSplashEnabled).not.toHaveBeenCalled()
  expect(mockPush).not.toHaveBeenCalled()
  expect(mockReplace).not.toHaveBeenCalled()
  expect(mockReplaceAll).not.toHaveBeenCalled()
})

it("still defers a protected home link to sign-in without running its handler", async () => {
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  await act(async () => {
    await processUrl("com.mentra://home")
    jest.advanceTimersByTime(100)
  })
  expect(mockGetSession).toHaveBeenCalledTimes(1)
  expect(mockSetPendingRoute).toHaveBeenCalledWith("com.mentra://home")
  expect(mockReplace).toHaveBeenCalledWith("/auth/start")
  expect(mockReplaceAll).not.toHaveBeenCalled()
})

describe("someone signed in through their company", () => {
  const openHome = async () => {
    render(
      <DeeplinkProvider>
        <Probe />
      </DeeplinkProvider>,
    )
    await act(async () => {
      await processUrl("com.mentra://home")
      jest.runOnlyPendingTimers()
    })
  }

  beforeEach(() => {
    mockCompanySignIn = true
  })

  it("follows a protected link, though the phone holds no Mentra account session", async () => {
    mockMicrosoftGetSession.mockResolvedValue({identity: {subject: "person"}, accessToken: "token"})
    await openHome()
    expect(mockReplace).not.toHaveBeenCalledWith("/auth/start")
    expect(mockSetPendingRoute).not.toHaveBeenCalledWith("com.mentra://home")
    expect(mockGetSession).not.toHaveBeenCalled()
  })

  it("stays signed in when Microsoft can't renew the token right now", async () => {
    mockMicrosoftGetSession.mockResolvedValue({identity: {subject: "person"}})
    await openHome()
    expect(mockReplace).not.toHaveBeenCalledWith("/auth/start")
  })

  it("goes to sign-in once the company account is signed out", async () => {
    mockMicrosoftGetSession.mockResolvedValue(null)
    await openHome()
    expect(mockReplace).toHaveBeenCalledWith("/auth/start")
  })
})

it.each(["signed out", "expired", "unavailable"])(
  "opens the diagnostic modal without auth redirection when the session is %s",
  async (state) => {
    if (state === "expired") mockGetSession.mockResolvedValue({is_error: () => true})
    if (state === "unavailable") mockGetSession.mockRejectedValue(new Error("session unavailable"))
    render(
      <DeeplinkProvider>
        <Probe />
      </DeeplinkProvider>,
    )
    await act(async () => {
      await processUrl(incidentUrl)
      jest.advanceTimersByTime(100)
    })
    expect(mockIncidentRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({params: expect.objectContaining({alert_id: "run-1"})}),
    )
    expect(mockGetSession).not.toHaveBeenCalled()
    expect(mockSetPendingRoute).not.toHaveBeenCalled()
    expect(mockPush).not.toHaveBeenCalled()
    expect(mockReplace).not.toHaveBeenCalled()
    expect(mockReplaceAll).not.toHaveBeenCalled()
  },
)

it("shows a dismissible authenticated incident modal without changing the existing navigation", async () => {
  mockGetSession.mockResolvedValue({is_error: () => false, value: {token: "test-session"}})
  const tree = render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  await act(async () => {
    await processUrl(incidentUrl)
  })
  expect(mockIncidentRequest).toHaveBeenLastCalledWith(
    expect.objectContaining({
      params: {
        alert_id: "run-1",
        failure_code: "ota_failed",
        failure_message: "failed & stopped",
      },
    }),
  )
  expect(mockPush).not.toHaveBeenCalled()
  expect(mockReplaceAll).not.toHaveBeenCalled()
  fireEvent.press(tree.getByTestId("incident-report-done"))
  expect(tree.queryByTestId("incident-report-done")).toBeNull()
})

const signupCallback = "com.mentra://auth/callback#access_token=signup-token&refresh_token=provider-refresh&type=signup"

it("waits for signup sign-in before navigating and ignores duplicate callbacks", async () => {
  let finish!: (result: {is_error: () => boolean}) => void
  mockCompleteSignupVerification.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve
    }),
  )
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  let processing!: Promise<void>
  await act(async () => {
    processing = processUrl(signupCallback)
  })
  expect(mockCompleteSignupVerification).toHaveBeenCalledWith("signup-token", expect.any(Function))
  expect(mockReplaceAll).not.toHaveBeenCalled()
  await act(async () => {
    finish({is_error: () => false, value: "signed_in"} as never)
    await processing
    await processUrl(signupCallback)
  })
  expect(mockCompleteSignupVerification).toHaveBeenCalledTimes(1)
  expect(mockReplaceAll).toHaveBeenCalledWith("/")
  expect(mockSetSplashEnabled).toHaveBeenLastCalledWith(false)
})

it("completes a signup link that launches the app", async () => {
  jest.mocked(Linking.getInitialURL).mockResolvedValue(signupCallback)
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  await act(async () => {
    await Promise.resolve()
  })
  await act(async () => {
    await jest.runAllTimersAsync()
  })
  expect(mockCompleteSignupVerification).toHaveBeenCalledWith("signup-token", expect.any(Function))
  expect(mockReplaceAll).toHaveBeenCalledWith("/")
})

it("shows a login error when signup exchange fails", async () => {
  mockCompleteSignupVerification.mockResolvedValue({is_error: () => true, error: new Error("expired")})
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  await act(async () => {
    await processUrl(signupCallback)
  })
  expect(mockReplace).toHaveBeenCalledWith("/auth/start?authError=invalid_grant")
  expect(mockReplaceAll).not.toHaveBeenCalled()
  expect(mockSetSplashEnabled).toHaveBeenLastCalledWith(false)
})

it("asks over a lifted splash before a signup link signs in to an account this phone didn't start", async () => {
  mockConfirmLinkSignIn.mockResolvedValue(true)
  mockCompleteSignupVerification.mockImplementation(
    async (_token: string, confirm: (a: unknown) => Promise<boolean>) => {
      const accepted = await confirm({email: "other@example.test", current: {email: "me@example.test"}})
      return {is_error: () => false, value: accepted ? "signed_in" : "declined"}
    },
  )
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  await act(async () => {
    await processUrl(signupCallback)
  })
  expect(mockConfirmLinkSignIn).toHaveBeenCalledWith({email: "other@example.test", current: {email: "me@example.test"}})
  const splashOff = mockSetSplashEnabled.mock.invocationCallOrder.filter(
    (_order, index) => mockSetSplashEnabled.mock.calls[index][0] === false,
  )
  expect(splashOff[0]).toBeLessThan(mockConfirmLinkSignIn.mock.invocationCallOrder[0])
  expect(mockReplaceAll).toHaveBeenCalledWith("/")
})

it("leaves the callback splash for the current account when the person declines a signup link", async () => {
  mockCompleteSignupVerification.mockResolvedValue({is_error: () => false, value: "declined"})
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  await act(async () => {
    await processUrl(signupCallback)
  })
  expect(mockReplaceAll).toHaveBeenCalledWith("/")
  expect(mockReplace).not.toHaveBeenCalled()
})

describe("password reset links", () => {
  const attackerFragment = "#access_token=attacker-access&refresh_token=attacker-refresh&type=recovery"
  const links = [
    `com.mentra://auth/reset-password${attackerFragment}`,
    `https://apps.mentraglass.com/auth/reset-password${attackerFragment}`,
    `https://apps.mentra.glass/auth/reset-password${attackerFragment}`,
  ]

  it.each(links)("never adopts tokens or leaves the signed-in account: %s", async (link) => {
    mockGetSession.mockResolvedValue({is_error: () => false, value: {token: "victim-session"}})
    render(
      <DeeplinkProvider>
        <Probe />
      </DeeplinkProvider>,
    )
    await act(async () => {
      await processUrl(link)
    })
    expect(mockUpdateSessionWithTokens).not.toHaveBeenCalled()
    expect(mockCompleteSignupVerification).not.toHaveBeenCalled()
    expect(mockCompleteOAuthHandoff).not.toHaveBeenCalled()
    expect(mockReplace).not.toHaveBeenCalled()
    expect(mockReplaceAll).not.toHaveBeenCalled()
  })

  it.each([...links, "com.mentra://auth/reset-password/#access_token=attacker-access"])(
    "shows a signed-out person sign-in with the invalid-link message: %s",
    async (link) => {
      render(
        <DeeplinkProvider>
          <Probe />
        </DeeplinkProvider>,
      )
      await act(async () => {
        await processUrl(link)
      })
      expect(mockUpdateSessionWithTokens).not.toHaveBeenCalled()
      expect(mockReplace).toHaveBeenCalledWith("/auth/start?authError=invalid_reset_link")
      expect(mockReplaceAll).not.toHaveBeenCalled()
    },
  )

  it("keeps the link's tokens out of the logs", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {})
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      render(
        <DeeplinkProvider>
          <Probe />
        </DeeplinkProvider>,
      )
      await act(async () => {
        await processUrl(links[0])
        await processUrl("com.mentra://auth/callback?code=secret-handoff&state=secret-state")
      })
      const logged = JSON.stringify([...log.mock.calls, ...warn.mock.calls])
      expect(logged).not.toContain("attacker-access")
      expect(logged).not.toContain("attacker-refresh")
      expect(logged).not.toContain("secret-handoff")
    } finally {
      log.mockRestore()
      warn.mockRestore()
    }
  })
})

it("does not exchange an expired confirmation link", async () => {
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  await act(async () => {
    await processUrl("com.mentra://auth/callback#error=access_denied&error_code=otp_expired&type=signup")
  })
  expect(mockCompleteSignupVerification).not.toHaveBeenCalled()
  expect(mockReplace).toHaveBeenCalledWith("/auth/start?authError=otp_expired")
})

const authoringUrl =
  "com.mentra://test/load-miniapp?package=com.mentra.notes&version=1.0.27&url=http%3A%2F%2F127.0.0.1%3A3000%2Fbundle.zip"
it("handles the native authoring URL without a settings-screen navigation", async () => {
  mockGetSession.mockResolvedValue({is_error: () => false, value: {token: "test-session"}})
  mockLoadAuthoringMiniapp.mockResolvedValue({packageName: "com.mentra.notes", version: "1.0.27"})
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  await act(async () => {
    await processUrl(authoringUrl)
  })
  expect(mockLoadAuthoringMiniapp).toHaveBeenCalledWith(authoringUrl)
  expect(mockPush).not.toHaveBeenCalled()
})
it("does not install a miniapp without a signed-in session", async () => {
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  await act(async () => {
    await processUrl(authoringUrl)
  })
  expect(mockLoadAuthoringMiniapp).not.toHaveBeenCalled()
  expect(mockSetPendingRoute).toHaveBeenCalledWith(authoringUrl)
})

it("consumes an auth-deferred authoring link immediately after sign-in exactly once", async () => {
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  const url =
    "com.mentra://test/load-miniapp?package=com.mentra.notes&version=1.0.27&url=http%3A%2F%2Flocal%2Fbundle.zip"
  await act(async () => {
    await processUrl(url)
  })
  expect(mockLoadAuthoringMiniapp).not.toHaveBeenCalled()
  mockGetSession.mockResolvedValue({is_error: () => false, value: {token: "test-session"}})
  mockRequestAttendedPermissions.mockResolvedValue({requestId: "batch-1"})
  mockPendingRoute = null
  await act(async () => {
    await processUrl(url, false, true)
    await processUrl(url)
  })
  expect(mockLoadAuthoringMiniapp).toHaveBeenCalledTimes(1)
})

it("consumes a cold-start authoring link during the startup delay exactly once", async () => {
  mockGetSession.mockResolvedValue({is_error: () => false, value: {token: "test-session"}})
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  let startup: Promise<void>
  await act(async () => {
    startup = processUrl(authoringUrl, true)
    await Promise.resolve()
  })
  expect(mockPendingRoute).toBe(authoringUrl)
  mockRequestAttendedPermissions.mockResolvedValue({requestId: "batch-1"})
  mockPendingRoute = null
  await act(async () => {
    await processUrl(authoringUrl, false, true)
    await jest.advanceTimersByTimeAsync(1000)
    await startup!
    await processUrl(authoringUrl)
  })
  expect(mockLoadAuthoringMiniapp).toHaveBeenCalledTimes(1)
})

it("ignores a duplicate native event while the cold-start pending route remains set", async () => {
  mockGetSession.mockResolvedValue({is_error: () => false, value: {token: "test-session"}})
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  let startup: Promise<void>
  await act(async () => {
    startup = processUrl(authoringUrl, true)
    await Promise.resolve()
    await processUrl(authoringUrl)
  })
  expect(mockLoadAuthoringMiniapp).not.toHaveBeenCalled()
  await act(async () => {
    await jest.advanceTimersByTimeAsync(1000)
    await startup!
  })
  expect(mockLoadAuthoringMiniapp).toHaveBeenCalledTimes(1)
  expect(mockPendingRoute).toBeNull()
})

it("claims a pending replay before concurrent authentication completes", async () => {
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  await act(async () => {
    await processUrl(authoringUrl)
  })
  let authenticated!: (value: unknown) => void
  mockGetSession.mockReturnValue(
    new Promise((resolve) => {
      authenticated = resolve
    }),
  )
  let first: Promise<void>
  await act(async () => {
    first = processUrl(authoringUrl, false, true)
    await processUrl(authoringUrl, false, true)
    authenticated({is_error: () => false, value: {token: "test-session"}})
    await first!
  })
  expect(mockLoadAuthoringMiniapp).toHaveBeenCalledTimes(1)
  expect(mockPendingRoute).toBeNull()
})

// Opening the existing controls must not enable Super Mode or change a device setting.
it("opens Super Settings for an authenticated user", async () => {
  mockGetSession.mockResolvedValue({is_error: () => false, value: {token: "signed-in"}})
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  await act(async () => {
    await processUrl("com.mentra://miniapps/settings/super")
  })
  expect(mockPush).toHaveBeenCalledWith("/miniapps/settings/super")
})

it("explicit attended route requests without auth, an extra page, or splash and leaves passive status separate", async () => {
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )
  const url =
    "com.mentra://test/request-permissions?request_id=batch-1&readback_id=read-1&features=camera&timeout_ms=1000"
  await act(async () => {
    await processUrl(url)
  })
  expect(mockRequestAttendedPermissions).toHaveBeenCalledWith(url)
  expect(mockPublishPermissionStatus).not.toHaveBeenCalled()
  expect(mockGetSession).not.toHaveBeenCalled()
  expect(mockIncidentRequest).not.toHaveBeenCalled()
  expect(mockPush).not.toHaveBeenCalled()
  expect(mockReplaceAll).not.toHaveBeenCalled()
  expect(mockSetSplashEnabled).not.toHaveBeenCalled()
})

describe("the Settings link", () => {
  const settings = {packageName: "com.mentra.settings", name: "Settings"}

  beforeEach(() => {
    mockGetSession.mockResolvedValue({is_error: () => false, value: {token: "test-session"}})
    mockMiniappsList.mockReturnValue([settings])
  })

  it.each(["com.mentra://settings", "com.mentra:///settings", "/settings"])(
    "starts Settings from %s before opening its existing overlay",
    async (url) => {
      let completeStart!: (started: boolean) => void
      mockMiniappsStart.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          completeStart = resolve
        }),
      )
      render(
        <DeeplinkProvider>
          <Probe />
        </DeeplinkProvider>,
      )
      await act(async () => {
        const opening = processUrl(url)
        await Promise.resolve()
        expect(mockSetForeground).not.toHaveBeenCalled()
        completeStart(true)
        await opening
      })
      expect(mockMiniappsStart).toHaveBeenCalledWith(settings, {trigger: "user", skipNavigation: true})
      expect(mockSetForeground).toHaveBeenCalledWith(settings.packageName)
      expect(mockPush).not.toHaveBeenCalled()
      expect(mockReplaceAll).not.toHaveBeenCalled()
    },
  )

  it("preserves the current page when the normal miniapp start is refused", async () => {
    mockMiniappsStart.mockResolvedValueOnce(false)
    render(
      <DeeplinkProvider>
        <Probe />
      </DeeplinkProvider>,
    )
    await act(async () => {
      await processUrl("com.mentra://settings")
    })
    expect(mockMiniappsStart).toHaveBeenCalledTimes(1)
    expect(mockSetForeground).not.toHaveBeenCalled()
    expect(mockPush).not.toHaveBeenCalled()
  })

  it("preserves the current page when Settings is not registered", async () => {
    mockMiniappsList.mockReturnValueOnce([])
    render(
      <DeeplinkProvider>
        <Probe />
      </DeeplinkProvider>,
    )
    await act(async () => {
      await processUrl("com.mentra://settings")
    })
    expect(mockMiniappsStart).not.toHaveBeenCalled()
    expect(mockSetForeground).not.toHaveBeenCalled()
    expect(mockPush).not.toHaveBeenCalled()
  })

  it("keeps authentication required instead of opening Settings while signed out", async () => {
    mockGetSession.mockResolvedValueOnce({is_error: () => false, value: {token: undefined}})
    render(
      <DeeplinkProvider>
        <Probe />
      </DeeplinkProvider>,
    )
    await act(async () => {
      await processUrl("com.mentra://settings")
    })
    expect(mockMiniappsStart).not.toHaveBeenCalled()
    expect(mockSetForeground).not.toHaveBeenCalled()
    expect(mockPush).not.toHaveBeenCalled()
    expect(mockSetPendingRoute).toHaveBeenCalledWith("com.mentra://settings")
  })
})

describe("the Gallery link", () => {
  const gallery = {packageName: "com.mentra.camera", name: "Gallery"}
  const galleryUrl = "com.mentra://asg/gallery"

  beforeEach(() => {
    mockGetSession.mockResolvedValue({is_error: () => false, value: {token: "test-session"}})
    mockMiniappsList.mockReturnValue([gallery])
  })

  it("opens Gallery the way a tap on Home does: a user start, then on screen", async () => {
    mockMiniappsStart.mockResolvedValue(true)
    render(
      <DeeplinkProvider>
        <Probe />
      </DeeplinkProvider>,
    )
    await act(async () => {
      await processUrl(galleryUrl)
    })
    expect(mockMiniappsStart).toHaveBeenCalledWith(gallery, {trigger: "user", skipNavigation: true})
    expect(mockSetForeground).toHaveBeenCalledWith("com.mentra.camera")
    expect(mockPush).not.toHaveBeenCalled()
  })

  it("shows nothing when the start is refused, as Home does (glasses not connected, an update running)", async () => {
    mockMiniappsStart.mockResolvedValue(false)
    render(
      <DeeplinkProvider>
        <Probe />
      </DeeplinkProvider>,
    )
    await act(async () => {
      await processUrl(galleryUrl)
    })
    expect(mockSetForeground).not.toHaveBeenCalled()
    expect(mockPush).not.toHaveBeenCalled()
  })

  it("still opens the Gallery screen before the built-in miniapps are registered", async () => {
    mockMiniappsList.mockReturnValue([])
    render(
      <DeeplinkProvider>
        <Probe />
      </DeeplinkProvider>,
    )
    await act(async () => {
      await processUrl(galleryUrl)
    })
    expect(mockMiniappsStart).not.toHaveBeenCalled()
    expect(mockPush).toHaveBeenCalledWith("/asg/gallery")
  })
})

describe("miniapp install links", () => {
  const signedIn = () => mockGetSession.mockResolvedValue({is_error: () => false, value: {token: "test-session"}})

  it.each([
    "https://apps.mentraglass.com/open?url=https%3A%2F%2Fnotes.example.com%2F",
    "https://apps.mentra.glass/open/?url=https%3A%2F%2Fnotes.example.com%2F",
    "com.mentra://open?url=https%3A%2F%2Fnotes.example.com%2F",
    "https://apps.mentraglass.com/package/com.example.notes",
    "https://apps.mentraglass.com/package/com.example.notes/",
    "https://apps.mentraglass.com/app/com.example.notes",
    "com.mentra://package/com.example.notes",
    "https://apps.mentraglass.com/dev/open?url=https%3A%2F%2Fnotes.example.com%2F",
    "https://apps.mentraglass.com/dev/package/com.example.notes",
  ])("hands %s to the install flow, with no app splash over the miniapp's own", async (url) => {
    signedIn()
    render(
      <DeeplinkProvider>
        <Probe />
      </DeeplinkProvider>,
    )
    await act(async () => {
      await processUrl(url)
    })
    // A dev link opens at once, never asking.
    expect(mockStartMiniappInstallFromLink).toHaveBeenCalledWith(url, "link", {direct: url.includes("/dev/")})
    expect(mockSetSplashEnabled).not.toHaveBeenCalled()
    expect(mockPush).not.toHaveBeenCalled()
    expect(mockReplaceAll).not.toHaveBeenCalled()
  })

  it("reads an open link whose host a source stripped", async () => {
    signedIn()
    render(
      <DeeplinkProvider>
        <Probe />
      </DeeplinkProvider>,
    )
    await act(async () => {
      await processUrl("/open?url=https%3A%2F%2Fnotes.example.com%2F")
    })
    expect(mockStartMiniappInstallFromLink).toHaveBeenCalledWith(
      "https://apps.mentra.glass/open?url=https%3A%2F%2Fnotes.example.com%2F",
      "link",
      {direct: false},
    )
  })

  it("shows no toast: the flow's splash says the miniapp is opening", async () => {
    signedIn()
    render(
      <DeeplinkProvider>
        <Probe />
      </DeeplinkProvider>,
    )
    await act(async () => {
      await processUrl("https://apps.mentraglass.com/open?url=https%3A%2F%2Fnotes.example.com%2F")
    })
    expect(mockStartMiniappInstallFromLink).toHaveBeenCalledTimes(1)
    expect(mockToastShow).not.toHaveBeenCalled()
  })

  it("waits for sign-in before installing", async () => {
    const url = "https://apps.mentraglass.com/open?url=https%3A%2F%2Fnotes.example.com%2F"
    render(
      <DeeplinkProvider>
        <Probe />
      </DeeplinkProvider>,
    )
    await act(async () => {
      await processUrl(url)
    })
    expect(mockStartMiniappInstallFromLink).not.toHaveBeenCalled()
    expect(mockSetPendingRoute).toHaveBeenCalledWith(url)
  })

  it("ignores the same link again while it is opening", async () => {
    signedIn()
    let finish!: () => void
    mockStartMiniappInstallFromLink.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)))
    const url = "https://apps.mentraglass.com/open?url=https%3A%2F%2Fnotes.example.com%2F"
    render(
      <DeeplinkProvider>
        <Probe />
      </DeeplinkProvider>,
    )
    let first!: Promise<void>
    await act(async () => {
      first = processUrl(url)
      await Promise.resolve()
    })
    await act(async () => {
      await processUrl(url, true)
    })
    expect(mockStartMiniappInstallFromLink).toHaveBeenCalledTimes(1)
    await act(async () => {
      finish()
      await first
    })
  })
})

// The boot screen knows who is signed in: it sends them Home, and anyone else to their deployment's sign-in. The sign-in
// screen itself doesn't check, and on a managed phone it drops the saved deployment, so no link may open it directly.
it.each([
  "com.mentra://asg/gallery-settings",
  "com.mentra://no-such-screen",
  "https://apps.mentra.glass/no/such/page",
  "com.mentra://auth/start",
])("lets the boot screen route %s, so it can't put a signed-in person on sign-in", async (url) => {
  mockGetSession.mockResolvedValue({is_error: () => false, value: {token: "signed-in"}})
  render(
    <DeeplinkProvider>
      <Probe />
    </DeeplinkProvider>,
  )

  await act(async () => {
    await processUrl(url)
    jest.runAllTimers()
  })

  expect(mockReplaceAll.mock.calls).toEqual([["/"]])
  expect(mockReplace).not.toHaveBeenCalled()
})
