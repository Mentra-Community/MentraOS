import * as Linking from "expo-linking"
import * as WebBrowser from "expo-web-browser"
import {FC, ReactNode, createContext, useContext, useEffect, useRef, useState} from "react"
import {AppState, Platform} from "react-native"

import {APP_SCHEME} from "@/constants/appConfig"
import {cameraPackageName, settingsPackageName} from "@/constants/miniapps"
import {useSplashLoader} from "@/contexts/SplashLoaderProvider"
import {microsoftSignInProvider} from "@/services/deployment/auth"
import {deploymentStore} from "@/services/deployment/store"
import mentraAuth from "@/utils/auth/authClient"
import {confirmLinkSignIn} from "@/utils/auth/confirmLinkSignIn"
import {isMicrosoftSignInAnswer} from "@/utils/auth/microsoftSignInLink"
import {canSetGlassesWifiNetwork} from "@/utils/wifi/glassesWifiNetwork"
import {BgTimer, engine, glassesMicProbe, parseMicProbeParams, SETTINGS} from "@mentra/engine"
import {useNavigationStore} from "@/stores/navigation"
import IncidentReportRequest from "@/components/diagnostics/IncidentReportRequest"
import {loadAuthoringMiniapp} from "@/services/miniapps/loadAuthoringMiniapp"
import {startMiniappInstallFromLink} from "@/services/miniapps/miniappInstallFlow"
import {publishPermissionStatusRequest} from "@/services/permissionStatusRequest"
import {requestAttendedPermissions} from "@/services/attendedPermissionRequest"

/**
 * adb / zsh often backslash-escapes `&` in a custom-scheme URL. That turns
 * `?seconds=15&a2dp=none` into `?seconds=15\&a2dp=none`, which the URL parser
 * reads as `seconds=15\`. Undo that before matching routes.
 */
function sanitizeDeeplinkUrl(url: string): string {
  return url.replace(/\\&/g, "&").replace(/\\(?=$|[?#])/g, "")
}

/**
 * A link for logs: its path only. Auth links carry one-time codes and provider tokens in the query or fragment, and
 * phone logs leave the device in bug reports.
 */
function loggableUrl(url: string): string {
  return url.split(/[?#]/)[0]
}

/**
 * Whether someone is signed in, with the sign-in the active deployment uses: a company's Microsoft one, whose session
 * the Mentra account client doesn't hold, or a Mentra account.
 */
async function isSignedIn(): Promise<boolean> {
  const microsoft = microsoftSignInProvider(deploymentStore.getActive())
  if (microsoft) return Boolean(await microsoft.getSession())
  const res = await mentraAuth.getSession()
  return !res.is_error() && Boolean(res.value?.token)
}

/** Returns immediately if the app is already active, otherwise waits for it. */
const waitForActive = (): Promise<void> => {
  if (AppState.currentState === "active") return Promise.resolve()
  return new Promise((resolve) => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        sub.remove()
        resolve()
      }
    })
  })
}

export interface DeepLinkRouteUi {
  /** Lifts the splash, so a sheet the handler presents is visible. */
  hideSplash: () => void
}

export interface DeepLinkRoute {
  pattern: string
  handler: (url: string, params: Record<string, string>, ui: DeepLinkRouteUi) => void | Promise<void>
  requiresAuth?: boolean
  /**
   * No splash covers the current screen while the handler runs: diagnostic observations, and handlers that present
   * their own sheet or splash (which the splash would hide).
   */
  presentation?: "passive"
}

/**
 * The open link (`/open?url=<miniapp URL>`) and the package link (`/package/<packageName>`, and the directory's older
 * `/app/<packageName>`) open a miniapp, installing it first (distribution spec, "Installing"), as Universal Links
 * and App Links on apps.mentraglass.com and apps.mentra.glass, and on the app's own scheme. Mentra Dev claims the
 * same two under `/dev`. The flow shows the miniapp's splash while it reads the whole link, and says so when it names
 * no miniapp. A `/dev` link never asks: it opens the miniapp's screen at once and installs or updates the dev copy
 * under it, as a browser opens a page.
 */
const miniappInstallRoutes: DeepLinkRoute[] = [
  "/open",
  "/open/",
  "/package/:packageName",
  "/package/:packageName/",
  "/dev/open",
  "/dev/open/",
  "/dev/package/:packageName",
  "/dev/package/:packageName/",
  "/app/:packageName",
  "/app/:packageName/",
].map((pattern) => ({
  pattern,
  requiresAuth: true,
  presentation: "passive",
  handler: async (url: string) => {
    await startMiniappInstallFromLink(url, "link", {direct: pattern.startsWith("/dev/")})
  },
}))

/**
 * Define all deep link routes for the app
 */
const deepLinkRoutes: DeepLinkRoute[] = [
  // Home routes
  {
    pattern: "/",
    handler: (url: string, params: Record<string, string>) => {
      const nav = useNavigationStore.getState()
      // Don't navigate to home without authentication
      // Let the app's index route handle the navigation logic
      nav.replace("/")
    },
    requiresAuth: false, // Let index.tsx handle auth checking
  },
  {
    pattern: "/home",
    handler: (url: string, params: Record<string, string>) => {
      const nav = useNavigationStore.getState()
      nav.replaceAll("/home")
    },
    requiresAuth: true, // Require auth for explicit /home navigation
  },

  // Settings routes
  {
    pattern: "/settings",
    handler: async () => {
      const settings = engine.miniapps.list().find((app) => app.packageName === settingsPackageName)
      if (settings && (await engine.miniapps.start(settings, {trigger: "user", skipNavigation: true}))) {
        await engine.miniapps.setForeground(settingsPackageName)
      }
    },
    requiresAuth: true,
  },
  {
    // Open the existing controls without enabling Super Mode or changing settings.
    pattern: "/miniapps/settings/super",
    handler: () => {
      useNavigationStore.getState().push("/miniapps/settings/super")
    },
    requiresAuth: true,
  },
  {
    pattern: "/miniapps/settings/:section",
    handler: (url: string, params: Record<string, string>) => {
      const {section} = params
      const nav = useNavigationStore.getState()
      // Map section names to actual routes
      const sectionRoutes: Record<string, string> = {
        "profile": "/miniapps/settings/profile",
        "privacy": "/miniapps/settings/privacy",
        "developer": "/miniapps/settings/developer",
        "theme": "/miniapps/settings/theme",
        "change-password": "/miniapps/settings/change-password",
        "data-export": "/miniapps/settings/data-export",
        "dashboard": "/miniapps/settings/dashboard",
        // Test/benchmark route — only useful behind Super Mode.
        "stress-test": "/miniapps/settings/stress-test",
      }

      const route = sectionRoutes[section]
      if (route) {
        // Pass through query params — stress-test uses them
        const qsKeys = ["mb", "n", "autorun", "url", "jsc"]
        const qs = qsKeys
          .filter((k) => params[k] != null)
          .map((k) => `${k}=${encodeURIComponent(params[k])}`)
          .join("&")
        const fullRoute = qs ? `${route}?${qs}` : route
        nav.push(fullRoute as any)
      } else {
        nav.push("/settings")
      }
    },
    requiresAuth: true,
  },

  // Glasses management routes
  {
    pattern: "/glasses",
    handler: async (url: string, params: Record<string, string>) => {
      const nav = useNavigationStore.getState()
      nav.push("/glasses")
    },
    requiresAuth: true,
  },
  {
    pattern: "/asg/gallery",
    // Opened the way a tap on Home opens it: the apps store starts it (or refuses, with its alert) and shows it in
    // the overlay, so it runs and is counted like any other open. Before the built-in miniapps are registered, the
    // screen is pushed on its own.
    handler: async () => {
      const gallery = engine.miniapps.list().find((app) => app.packageName === cameraPackageName)
      if (!gallery) {
        useNavigationStore.getState().push("/asg/gallery")
        return
      }
      if (await engine.miniapps.start(gallery, {trigger: "user", skipNavigation: true})) {
        await engine.miniapps.setForeground(cameraPackageName)
      }
    },
    requiresAuth: true,
  },

  // Pairing routes
  {
    pattern: "/pairing",
    handler: async (url: string, params: Record<string, string>) => {
      const nav = useNavigationStore.getState()
      nav.push("/pairing/guide")
    },
    requiresAuth: true,
  },
  {
    pattern: "/pairing/:step",
    handler: (url: string, params: Record<string, string>) => {
      const {step} = params
      const nav = useNavigationStore.getState()
      // Mentra Live 2 has no Wi-Fi network to choose: the link opens nothing.
      if (
        step === "wifi-setup" &&
        !canSetGlassesWifiNetwork(engine.settings.get<string>(SETTINGS.default_wearable.key))
      ) {
        return
      }

      const pairingRoutes: Record<string, string> = {
        "guide": "/pairing/guide",
        "prep": "/pairing/prep",
        "bluetooth": "/pairing/bluetooth",
        "select-glasses": "/pairing/select-glasses-model",
        "wifi-setup": "/wifi/scan",
      }

      const route = pairingRoutes[step]
      if (route) {
        nav.push(route as any)
      } else {
        nav.push("/pairing/guide")
      }
    },
    requiresAuth: true,
  },

  // Authentication routes
  {
    // Through the boot screen, as an unknown link (`fallbackHandler`): a signed-in person stays signed in.
    pattern: "/auth/start",
    handler: () => {
      useNavigationStore.getState().replaceAll("/")
    },
  },
  {
    pattern: "/auth/callback",
    handler: async (url: string, params: Record<string, string>, ui: DeepLinkRouteUi) => {
      const nav = useNavigationStore.getState()
      // console.log("[LOGIN DEBUG] params:", params)
      // console.log("[LOGIN DEBUG] url:", url)

      const parseAuthParams = (url: string) => {
        const parts = url.split("#")
        if (parts.length < 2) return null
        const paramsString = parts[1]
        const params = new URLSearchParams(paramsString)
        return {
          access_token: params.get("access_token"),
          refresh_token: params.get("refresh_token"),
          token_type: params.get("token_type"),
          expires_in: params.get("expires_in"),
          type: params.get("type"), // signup, email_change, recovery, etc.
          // Error params (when link is expired/invalid)
          error: params.get("error"),
          error_code: params.get("error_code"),
          error_description: params.get("error_description"),
        }
      }

      // Account OAuth handoff (issue 019): core deep-links ?code=&state= query
      // params (no fragment). Swap the one-time code + in-app PKCE verifier for
      // the V2 session; an intercepted link is useless without the verifier.
      const query = new URLSearchParams(url.split("?")[1]?.split("#")[0] ?? "")
      const handoffCode = params.code ?? query.get("code")
      const handoffState = params.state ?? query.get("state")
      // OAuth redirects may preserve an empty fragment (a trailing #). Query
      // code/state identify the PKCE handoff independently of that fragment.
      if (handoffCode && handoffState) {
        const res = await mentraAuth.completeOAuthHandoff({code: handoffCode, state: handoffState})
        try {
          WebBrowser.dismissBrowser()
        } catch {
          // browser might not be open
        }
        if (res.is_error()) {
          console.error("[LOGIN DEBUG] OAuth handoff failed:", res.error)
          nav.replace(`/auth/start?authError=oauth_failed`)
          return
        }
        nav.setAnimation("none")
        nav.replaceAll("/")
        return
      }

      const authParams = parseAuthParams(url)

      // Check if there's an error in the URL (e.g., expired verification link)
      if (authParams?.error || authParams?.error_code) {
        console.log("[LOGIN DEBUG] Error in auth callback:", authParams.error_code, authParams.error_description)
        // Navigate to login with the error code so login screen can show the message
        nav.replace(`/auth/start?authError=${authParams.error_code || authParams.error}`)
        return
      }

      if (authParams?.type === "signup" && authParams.access_token) {
        // A link that would sign in to an account this phone didn't sign up for, or switch accounts, asks first.
        const res = await mentraAuth.completeSignupVerification(authParams.access_token, (account) => {
          ui.hideSplash()
          return confirmLinkSignIn(account)
        })
        try {
          WebBrowser.dismissBrowser()
        } catch {
          // The confirmation link may have opened outside an in-app browser.
        }
        if (res.is_error()) {
          console.error("Email verification sign-in failed:", res.error)
          nav.replace("/auth/start?authError=invalid_grant")
          return
        }
        // Expo Router already opened the callback's splash. Signed in or declined, "/" routes to the account the app
        // uses now, or to sign-in.
        nav.setAnimation("none")
        nav.replaceAll("/")
        return
      }

      if (authParams && authParams.access_token && authParams.refresh_token) {
        // Fragment tokens come from GoTrue links (email verification, legacy
        // magic links). They are SUPABASE tokens: adopting them as V2 tokens
        // via updateSessionWithTokens would persist a broken session (every
        // core call rejects them). The account backend never hands tokens over
        // deep links, so just confirm the verification and route to login.
        console.log("[LOGIN DEBUG] GoTrue fragment link (type:", authParams.type, ") — routing to login")
        // Dismiss the WebView after successful authentication (non-blocking)
        console.log("[LOGIN DEBUG] About to dismiss browser, platform:", Platform.OS)
        try {
          const dismissResult = WebBrowser.dismissBrowser()
          console.log("[LOGIN DEBUG] dismissBrowser returned:", dismissResult, "type:", typeof dismissResult)
          if (dismissResult && typeof dismissResult.catch === "function") {
            dismissResult.catch(() => {
              // Ignore errors - browser might not be open
            })
          }
        } catch (dismissError) {
          console.log("[LOGIN DEBUG] Error calling dismissBrowser:", dismissError)
          // Ignore - browser might not be open or function might not exist
        }

        // The email is now verified server-side; the user signs in normally.
        // Use replace() instead of replaceAll() to avoid POP_TO_TOP errors
        // when the navigation stack is empty (coming back from browser).
        BgTimer.setTimeout(() => {
          try {
            nav.setAnimation("none")
            nav.replace("/auth/start")
          } catch (navError) {
            console.error("[LOGIN DEBUG] Error navigating to login:", navError)
          }
        }, 100)
        return // Don't do the navigation below
      }

      // Check if this is an auth callback without tokens
      if (!authParams) {
        // Try checking if user is already authenticated
        if (await isSignedIn()) nav.replace("/")
      }
    },
  },
  // Password reset is the code "Forgot password" emails (account spec). A reset link carries no session: any tokens in
  // it are ignored, so a link can never sign the phone in or replace the account signed in now. A signed-in person
  // stays where they are; a signed-out one sees sign-in with the invalid-link message, next to Forgot password.
  ...["/auth/reset-password", "/auth/reset-password/"].map((pattern) => ({
    pattern,
    handler: (_url: string, params: Record<string, string>) => {
      if (params.authed === "true") return
      useNavigationStore.getState().replace("/auth/start?authError=invalid_reset_link")
    },
  })),

  // Mirror/Gallery routes
  {
    pattern: "/mirror/gallery",
    handler: async (url: string, params: Record<string, string>) => {
      const nav = useNavigationStore.getState()
      nav.push("/mirror/gallery")
    },
    requiresAuth: true,
  },
  {
    pattern: "/mirror/video/:videoId",
    handler: async (url: string, params: Record<string, string>) => {
      const nav = useNavigationStore.getState()
      const {videoId} = params
      nav.push(`/mirror/video-player?videoId=${videoId}`)
    },
    requiresAuth: true,
  },

  // Dev tooling: glasses LC3 microphone level probe (see engine GlassesMicProbe).
  {
    pattern: "/test/mic-probe",
    handler: async (url: string, params: Record<string, string>) => {
      const nav = useNavigationStore.getState()
      const options = parseMicProbeParams(params)
      const query = new URLSearchParams()
      query.set("seconds", String(Math.round(options.durationMs / 1000)))
      query.set("a2dp", options.a2dp)
      if (options.a2dp === "tone") query.set("level", String(options.toneLevel ?? 0.2))
      if (options.source) query.set("mic", options.source)
      // Start here (after auth) so boot remounts of the screen cannot pin the
      // glasses mic during login or leave an orphaned soak after go-home.
      void glassesMicProbe.start(options)
      nav.push(`/test/mic-probe?${query.toString()}` as any)
    },
    requiresAuth: true,
  },

  // Search routes
  {
    pattern: "/search",
    handler: async (url: string, params: Record<string, string>) => {
      const nav = useNavigationStore.getState()
      const {q} = params
      const route = q ? `/search/search?q=${encodeURIComponent(q)}` : "/search/search"
      nav.push(route as any)
    },
    requiresAuth: true,
  },

  // Onboarding routes
  {
    pattern: "/welcome",
    handler: async (url: string, params: Record<string, string>) => {
      const nav = useNavigationStore.getState()
      nav.push("/welcome")
    },
  },
  {
    pattern: "/onboarding/welcome",
    handler: async (url: string, params: Record<string, string>) => {
      const nav = useNavigationStore.getState()
      nav.push("/onboarding/welcome")
    },
  },

  // Universal app link routes (for apps.mentra.glass). The /applet/webview
  // target for Cloud V1 apps is gone (Cloud V1 app end-of-life); app links
  // land on the installed app's info screen instead.
  {
    pattern: "/apps/:packageName",
    handler: async (url: string, params: Record<string, string>) => {
      const nav = useNavigationStore.getState()
      const {packageName} = params
      nav.push(`/applet/settings?packageName=${packageName}`)
    },
    requiresAuth: true,
  },
  {
    pattern: "/apps/:packageName/settings",
    handler: async (url: string, params: Record<string, string>) => {
      const nav = useNavigationStore.getState()
      const {packageName} = params
      nav.push(`/applet/settings?packageName=${packageName}`)
    },
    requiresAuth: true,
  },
  ...miniappInstallRoutes,
]

interface DeeplinkContextType {
  processUrl: (url: string, initial?: boolean, replayPending?: boolean) => Promise<void>
}

const DeeplinkContext = createContext<DeeplinkContextType>({} as DeeplinkContextType)

export const useDeeplink = () => useContext(DeeplinkContext)

export const DeeplinkProvider: FC<{children: ReactNode}> = ({children}) => {
  const [incidentParams, setIncidentParams] = useState<Record<string, unknown> | null>(null)
  const {setSplashEnabled} = useSplashLoader()
  const lastProcessed = useRef({url: null as string | null, time: 0})
  const nav = useNavigationStore.getState()
  const config = {
    scheme: APP_SCHEME,
    host: "apps.mentra.glass",
    routes: [
      {
        pattern: "/test/request-permissions",
        requiresAuth: false,
        presentation: "passive" as const,
        handler: async (url: string) => {
          try {
            const result = await requestAttendedPermissions(url)
            console.info("ATTENDED_PERMISSION_REQUEST", JSON.stringify(result))
          } catch (error) {
            console.error(
              "ATTENDED_PERMISSION_REQUEST_INCOMPLETE",
              error instanceof Error ? error.message : "request failed",
            )
          }
        },
      },
      {
        pattern: "/test/permissions",
        requiresAuth: false,
        presentation: "passive" as const,
        handler: async (url: string) => {
          try {
            await publishPermissionStatusRequest(url)
          } catch (error) {
            // Supporting diagnostics only. The fixed app-owned file is the
            // authoritative receipt; absence must remain unknown to the host.
            console.error("PERMISSION_STATUS_UNAVAILABLE", error instanceof Error ? error.message : String(error))
          }
        },
      },
      {
        pattern: "/test/submit-incident-report",
        handler: (url: string) => {
          const query = new URL(url).searchParams
          const params: Record<string, unknown> = {}
          query.forEach((_value, key) => {
            const values = query.getAll(key)
            params[key] = values.length === 1 ? values[0] : values
          })
          setIncidentParams(params)
        },
        // Diagnostics must preserve the failed screen even when auth is unavailable.
        // The modal and uploader report that failure without sending the user to login.
        requiresAuth: false,
      },
      {
        pattern: "/test/load-miniapp",
        requiresAuth: true,
        handler: async (url: string) => {
          try {
            const result = await loadAuthoringMiniapp(url)
            console.info("MINIAPP_LOAD_RESULT", JSON.stringify({status: "opened", ...result}))
          } catch (error) {
            console.error("MINIAPP_LOAD_RESULT", JSON.stringify({status: "failed", error: String(error)}))
            throw error
          }
        },
      },
      ...deepLinkRoutes,
    ],
    authCheckHandler: isSignedIn,
    // A link the app doesn't know: the boot screen sends a signed-in person Home, and anyone else to their
    // deployment's sign-in. Never the sign-in screen itself, which doesn't check who is signed in and, on a phone
    // whose company configures sign-in, drops the saved deployment to start over.
    fallbackHandler: (url: string) => {
      console.warn("Fallback handler called for URL:", loggableUrl(url))
      setTimeout(() => {
        nav.replaceAll("/")
      }, 100)
    },
  }

  const handleUrlRaw = async ({url}: {url: string}) => {
    processUrl(url, false)
  }

  useEffect(() => {
    const subscription = Linking.addEventListener("url", handleUrlRaw)
    Linking.getInitialURL().then((url) => {
      console.log("@@@@@@@@@@@@@ INITIAL URL @@@@@@@@@@@@@@@", url && loggableUrl(url))
      if (url) {
        processUrl(url, true)
      }
    })
    return () => subscription.remove()
  }, [])

  /**
   * Find matching route for the given URL
   */
  const findMatchingRoute = (url: URL): DeepLinkRoute | null => {
    const host = url.host
    let pathname = url.pathname
    const isAppScheme = url.protocol === `${config.scheme}:`
    if (isAppScheme && host) {
      pathname = `/${host}${pathname}`
    }

    for (const route of config.routes) {
      if (matchesPattern(pathname, route.pattern)) {
        return route
      }
    }

    return null
  }

  /**
   * Check if pathname matches the route pattern
   */
  const matchesPattern = (pathname: string, pattern: string): boolean => {
    // Convert pattern to regex
    // /user/:id -> /user/([^/]+)
    const regexPattern = pattern.replace(/:[^/]+/g, "([^/]+)").replace(/\*/g, ".*")

    const regex = new RegExp(`^${regexPattern}$`)
    return regex.test(pathname)
  }

  const extractParams = (url: URL, pattern: string): Record<string, string> => {
    const params: Record<string, string> = {}

    // Extract path parameters
    const pathParts = url.pathname.split("/").filter(Boolean)
    const patternParts = pattern.split("/").filter(Boolean)

    for (let i = 0; i < patternParts.length; i++) {
      const patternPart = patternParts[i]
      const pathPart = pathParts[i]

      if (patternPart.startsWith(":")) {
        const paramName = patternPart.slice(1)
        params[paramName] = pathPart || ""
      }
    }

    // Extract query parameters. Trailing `\` is the leftover from an escaped `&`.
    url.searchParams.forEach((value, key) => {
      params[key] = value.replace(/\\+$/g, "")
    })

    return params
  }

  const deferredUrl = useRef<string | null>(null)
  const processingUrls = useRef(new Set<string>())

  const processUrl = async (url: string, initial: boolean = false, replayPending = false) => {
    let claimed = false
    try {
      url = sanitizeDeeplinkUrl(url)
      // ignore expo-dev-deeplinks: (this was causing android to restart the app after hot-reloads twice)
      if (url.includes("expo-development-client")) {
        console.log("DEEPLINK: Ignoring expo-development-client URL")
        return
      }
      if (isMicrosoftSignInAnswer(url)) {
        console.log("DEEPLINK: Leaving Microsoft's sign-in answer to MSAL")
        return
      }

      // Deduplicate — iOS can fire the same universal link event multiple times,
      // and on cold start both getInitialURL and addEventListener fire for the
      // same URL. Initial calls skip the check but claim the URL so that the
      // duplicate addEventListener call is blocked. A route deferred to startup
      // or sign-in can be consumed immediately, regardless of the dedup window.
      const now = Date.now()
      const authReplay = replayPending && deferredUrl.current === url
      if (processingUrls.current.has(url)) return
      if (!initial && !authReplay && url === lastProcessed.current.url && now - lastProcessed.current.time < 3000) {
        console.log("DEEPLINK: Ignoring duplicate URL")
        return
      }
      lastProcessed.current = {url, time: now}

      // For initial URLs (cold start), set the pending route BEFORE the delay.
      // This prevents a race condition where index.tsx init completes during the
      // delay and calls navigateToDestination() before the pending route is set,
      // causing it to navigate to /home instead of the deep link target.
      if (initial) {
        deferredUrl.current = url
        nav.setPendingRoute(url)
        await new Promise((resolve) => setTimeout(resolve, 1000))
        // If index.tsx already consumed and re-processed the pending route
        // during the delay, don't double-process it
        if (nav.getPendingRoute() !== url) {
          console.log("DEEPLINK: Pending route was consumed during delay, skipping")
          return
        }
      }

      // Only startup's explicit pending-route consumer may bypass deduplication.
      // Claim before the asynchronous auth check so concurrent events cannot run it.
      if (processingUrls.current.has(url)) return
      processingUrls.current.add(url)
      claimed = true
      if (deferredUrl.current === url) deferredUrl.current = null
      if (nav.getPendingRoute() === url) nav.setPendingRoute(null)

      // small hack since some sources strip the host and we want to put the url into URL object here
      if (url.startsWith("/")) {
        url = "https://apps.mentra.glass" + url
      }

      const parsedUrl = new URL(url)
      const matchedRoute = findMatchingRoute(parsedUrl)

      if (!matchedRoute) {
        console.warn("No matching route found for URL:", loggableUrl(url))
        config.fallbackHandler?.(url)
        return
      }

      const authed = matchedRoute.requiresAuth === false ? false : await config.authCheckHandler()

      // Check authentication if required
      if (matchedRoute.requiresAuth && !authed) {
        console.warn("Authentication required for route:", matchedRoute.pattern)
        // Store the URL for after authentication
        deferredUrl.current = url
        nav.setPendingRoute(url)
        setTimeout(() => {
          try {
            nav.replace("/auth/start")
          } catch (error) {
            console.warn("Navigation failed, router may not be ready:", error)
          }
        }, 100)
        return
      }

      // Extract parameters from URL
      const params = extractParams(parsedUrl, matchedRoute.pattern)
      if (authed) {
        params.authed = "true"
      }
      if (!initial) {
        params.preloaded = "true"
      }

      try {
        console.log("@@@@@@@@@@@@@ MATCHED ROUTE @@@@@@@@@@@@@@@", matchedRoute.pattern)
        console.log("@@@@@@@@@@@@@ PARAMS @@@@@@@@@@@@@@@", Object.keys(params))
        console.log("@@@@@@@@@@@@@ URL @@@@@@@@@@@@@@@", loggableUrl(url))
        if (matchedRoute.presentation !== "passive") setSplashEnabled(true)
        // OAuth must start its one-time exchange while the browser is still
        // presented. A JS timer can be suspended during that transition.
        await matchedRoute.handler(url, params, {hideSplash: () => setSplashEnabled(false)})
      } catch (error) {
        console.warn("Route handler failed, router may not be ready:", error)
      } finally {
        if (matchedRoute.presentation !== "passive") setSplashEnabled(false)
      }
    } catch (error) {
      console.error("Error handling deep link:", error)
      config.fallbackHandler?.(url)
    } finally {
      if (claimed) processingUrls.current.delete(url)
    }
  }

  const contextValue: DeeplinkContextType = {
    processUrl,
  }

  return (
    <DeeplinkContext.Provider value={contextValue}>
      {children}
      {incidentParams && <IncidentReportRequest params={incidentParams} onDismiss={() => setIncidentParams(null)} />}
    </DeeplinkContext.Provider>
  )
}
