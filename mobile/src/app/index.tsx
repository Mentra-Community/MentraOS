import {useRootNavigationState} from "expo-router"
import {useState, useEffect, useRef, useCallback} from "react"
import {View, ActivityIndicator, Platform, Linking} from "react-native"
import semver from "semver"

import {Button, Header, Icon, type IconTypes, Screen, Text} from "@/components/ignite"
import {MentraLogoStandalone} from "@/components/brands/MentraLogoStandalone"
import {useAuth} from "@/contexts/AuthContext"
import {useDeeplink} from "@/contexts/DeeplinkContext"
import {useAppTheme} from "@/contexts/ThemeContext"
import {useNavigationStore} from "@/stores/navigation"
import {translate} from "@/i18n"
import mantle from "@/services/MantleManager"
import {SETTINGS, engine, useSetting, BgTimer, getAppBuildInfo} from "@mentra/engine"
import {SplashVideo} from "@/components/splash/SplashVideo"
import {resolvedEndpoints} from "@/services/cloudClient"
import {fetchMinimumClientVersion} from "@/utils/cloudVersion"
import {refreshWorkspaceManifest, useDeployment} from "@/services/deployment"
import {deploymentDebugOverrides} from "@/services/deployment/debugOverrides"
import {
  cloudSwitchSignsOut,
  deploymentSignInRoute,
  switchCloudEndpoints,
} from "@/services/deployment/switchCloudEndpoints"
import {confirmCloudSwitch} from "@/utils/confirmCloudSwitch"
import {enterPhoneModeIfAllowed} from "@/utils/pairing/unpairSavedGlasses"

// Types
type ScreenState = "loading" | "connection" | "outdated" | "missingVersion" | "success"

interface StatusConfig {
  icon: IconTypes
  iconColor: string
  title: string
  description: string
}

// Constants
const NAVIGATION_DELAY = 300
const DEEPLINK_DELAY = 1000

/**
 * The offline required-version cache is namespaced by the service that issued
 * the policy. Releases before Runtime owned `/api/client/min-version` cached a
 * bare Core floor under the same setting, and the two services can carry
 * different floors, so a value without this prefix is ignored rather than
 * enforced against the installed client.
 */
const CACHED_VERSION_SOURCE = "runtime:"

function readCachedRequiredVersion(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith(CACHED_VERSION_SOURCE)) return null
  const version = value.slice(CACHED_VERSION_SOURCE.length)
  return semver.valid(version) === version ? version : null
}

export default function InitScreen() {
  // Hooks
  const {theme} = useAppTheme()
  const {user, session, loading: authLoading} = useAuth()
  const {replace, replaceAll, getPendingRoute, setPendingRoute, clearHistoryAndGoHome, setAnimation} =
    useNavigationStore.getState()
  const {processUrl} = useDeeplink()
  const {activeDeployment, selectionResolved} = useDeployment()
  const rootNavigationState = useRootNavigationState()
  const isNavigationReady = rootNavigationState?.key != null

  // State
  const initStartedRef = useRef(false)
  // Whether this boot screen is still the route. Something else may replace it while boot awaits (an ended company
  // session lands on /auth/session-ended, Log Out on /auth/start): boot then has nowhere left to navigate from.
  const mountedRef = useRef(true)
  const manifestRefreshRef = useRef<Promise<void> | null>(null)
  const [state, setState] = useState<ScreenState>("loading")
  const [localVersion, setLocalVersion] = useState<string | null>(null)
  const [cloudVersion, setCloudVersion] = useState<string | null>(null)
  const [isUpdating, setIsUpdating] = useState(false)
  const [isUsingCustomUrl, setIsUsingCustomUrl] = useState(false)
  const [canSkipUpdate, setCanSkipUpdate] = useState(false)
  const [isRetrying, setIsRetrying] = useState(false)
  const [isBlockedByVersion, setIsBlockedByVersion] = useState(false)
  // Zustand store hooks
  // Runtime is the canonical boot version-policy service. Core keeps its
  // legacy endpoint only for already-released clients.
  const [superMode] = useSetting(SETTINGS.super_mode.key)
  const [appBootExtraInfo] = useSetting(SETTINGS.app_boot_extra_info.key)
  const [bootPhase, setBootPhase] = useState<string>("Starting up…")
  const [, setCachedRequiredVersion] = useSetting(SETTINGS.cached_required_version.key)
  const updateUrl =
    Platform.OS === "ios"
      ? activeDeployment.manifest.appUpdates.storeUrls.ios
      : activeDeployment.manifest.appUpdates.storeUrls.android

  // Helper Functions
  const getLocalVersion = (): string | null => semver.valid(getAppBuildInfo().appVersion)

  const checkCustomUrl = async (): Promise<boolean> => {
    const overrides = deploymentDebugOverrides(activeDeployment)
    const isCustom = Boolean(overrides.core || overrides.runtime)
    setIsUsingCustomUrl(isCustom)
    return isCustom
  }

  const setAnimationDelayed = () => {
    BgTimer.setTimeout(() => {
      setAnimation("simple_push")
    }, 800)
  }

  // Leaving the boot screen is a cut, as on the way to Home: its loading view
  // is the native splash's continuation, and a fade dissolved it into a blank
  // frame before the next screen drew.
  const leaveBootTo = (path: string) => {
    if (!mountedRef.current) return
    replaceAll(path)
    setAnimationDelayed()
  }

  useEffect(() => {
    console.log("INDEX: MOUNTED")
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      console.log("INDEX: UNMOUNTED")
    }
  }, [])

  const navigateToDestination = useCallback(async () => {
    console.log("INDEX: navigateToDestination()")
    if (!mountedRef.current) return
    if (!user?.id) {
      await new Promise((resolve) => setTimeout(resolve, NAVIGATION_DELAY))
      if (!mountedRef.current) return
      replace(activeDeployment.kind === "workspace" ? "/auth/workspace-signin" : "/auth/start", {
        transition: "none",
      })
      return
    }

    // Read directly from the store so we see values that mantle.init() just
    // loaded from the server, regardless of React render timing.
    const onboardingDone = engine.settings.get(SETTINGS.onboarding_completed.key)
    const wearable = engine.settings.get(SETTINGS.default_wearable.key)

    if (!onboardingDone && !wearable) {
      await new Promise((resolve) => setTimeout(resolve, NAVIGATION_DELAY))
      if (!mountedRef.current) return
      replace("/onboarding/welcome", {transition: "none"})
      return
    }

    // A phone with no glasses at all (unpaired before Unpair went to Phone Mode, or never paired) is in Phone Mode.
    if (engine.pairing.identity().kind === "none") {
      await enterPhoneModeIfAllowed().catch((error) => console.warn("INDEX: could not enter Phone Mode:", error))
      if (!mountedRef.current) return
    }

    const pendingRoute = getPendingRoute()
    if (pendingRoute) {
      setPendingRoute(null)
      // Navigate to home first so the deep link screen has a proper back destination
      clearHistoryAndGoHome({transition: "none"})
      setTimeout(() => processUrl(pendingRoute, false, true), DEEPLINK_DELAY)
      return
    }

    await new Promise((resolve) => setTimeout(resolve, NAVIGATION_DELAY))
    if (!mountedRef.current) return
    setAnimationDelayed()
    clearHistoryAndGoHome({transition: "none"})
  }, [user, getPendingRoute, processUrl, clearHistoryAndGoHome, replace, replaceAll, setPendingRoute, setAnimation])

  const checkLoggedIn = async (): Promise<void> => {
    if (!user) {
      leaveBootTo(activeDeployment.kind === "workspace" ? "/auth/workspace-signin" : "/auth/start")
      return
    }
    await handleTokenExchange()
  }

  const handleTokenExchange = async (): Promise<void> => {
    console.log("INDEX: handleTokenExchange()")
    // Cloud V2 cutover (issue 019): the app holds V2 tokens directly. There is no
    // legacy Cloud V1 exchange; cloud-client obtains and exchanges a subject token
    // itself via the auth provider. Boot just needs a valid session, then init.
    const token = session?.token
    if (!token) {
      // A cached user alone cannot start Engine. Return to login instead of
      // leaving Continue Anyway and Retry looping on the auth-error screen.
      leaveBootTo(activeDeployment.kind === "workspace" ? "/auth/workspace-signin" : "/auth/start")
      return
    }

    // Engine reads the workspace's miniapps and features once, when it starts.
    await manifestRefreshRef.current
    setBootPhase("Initializing core…")
    await mantle.init()

    setBootPhase("Navigating…")
    await navigateToDestination()
  }

  // After a Core switch signed the person out, this render's `user` is stale: go to sign-in instead.
  const checkCloudVersion = async (isRetry = false, afterSignOut = false): Promise<void> => {
    // Only show loading screen on initial load, not on retry
    if (!isRetry) {
      setState("loading")
    } else {
      setIsRetrying(true)
    }
    setBootPhase("Checking for updates…")

    const localVer = getLocalVersion()
    console.log("INDEX: Local version:", localVer)

    if (!localVer) {
      // A build defect, not a network failure: retrying cannot help.
      console.error("Failed to get local version: EXPO_PUBLIC_MENTRAOS_VERSION is not set in this build")
      setState("missingVersion")
      setIsRetrying(false)
      return
    }

    const versionRuntimeUrl = resolvedEndpoints().runtime
    // Reset may have cleared settings while this callback still closes over the
    // previous render. Read the current cache before enforcing an offline floor.
    const cachedVersion =
      activeDeployment.kind === "consumer"
        ? readCachedRequiredVersion(engine.settings.get(SETTINGS.cached_required_version.key))
        : null

    // Runtime serves the policy before authentication. Retries cover boot-time
    // DNS blips that would otherwise dump users at the connection screen.
    const res = await fetchMinimumClientVersion(versionRuntimeUrl, 3, 1000)
    if (res.is_error()) {
      console.error("Failed to fetch minimum client version:", res.error)

      // Even offline, check cached required version to block outdated apps
      if (cachedVersion && semver.lt(localVer, cachedVersion)) {
        console.log(`INDEX: Offline but app is below cached required version (${localVer} < ${cachedVersion})`)
        setLocalVersion(localVer)
        setCloudVersion(cachedVersion)
        setCanSkipUpdate(false)
        setIsBlockedByVersion(true)
        setState("outdated")
        setIsRetrying(false)
        return
      }

      setIsBlockedByVersion(false)
      setState("connection")
      setIsRetrying(false)
      return
    }

    const {required, recommended} = res.value
    console.log(`INDEX: Version check: local=${localVer}, required=${required}, recommended=${recommended}`)

    // Cache the required version for offline enforcement
    if (activeDeployment.kind === "consumer" && required && required !== cachedVersion) {
      setCachedRequiredVersion(`${CACHED_VERSION_SOURCE}${required}`)
    }

    if (semver.lt(localVer, recommended)) {
      setLocalVersion(localVer)
      setCloudVersion(recommended)
      setCanSkipUpdate(!semver.lt(localVer, required))
      setIsBlockedByVersion(semver.lt(localVer, required))
      setState("outdated")
      setIsRetrying(false)
      return
    }

    setIsRetrying(false)
    if (afterSignOut) {
      leaveBootTo(deploymentSignInRoute(activeDeployment))
      return
    }
    checkLoggedIn()
  }

  const handleUpdate = async (): Promise<void> => {
    if (!updateUrl) return
    setIsUpdating(true)
    try {
      await Linking.openURL(updateUrl)
    } catch (error) {
      console.error("Error opening store:", error)
    } finally {
      setIsUpdating(false)
    }
  }

  const managedSupportUrl = activeDeployment.manifest.links.supportUrl

  const handleContactSupport = async (): Promise<void> => {
    if (!managedSupportUrl) return
    try {
      await Linking.openURL(managedSupportUrl)
    } catch (error) {
      console.error("Error opening support link:", error)
    }
  }

  const handleResetUrl = async (): Promise<void> => {
    try {
      const signOut = await cloudSwitchSignsOut(activeDeployment, "")
      if (signOut && !(await confirmCloudSwitch("reset"))) return
      setIsRetrying(true)
      // No miniapp is open on this screen, so it stays put and routes after the default backend's version check.
      const {signedOut} = await switchCloudEndpoints(
        activeDeployment,
        {core: "", runtime: ""},
        {signOut, navigate: false},
      )
      setIsUsingCustomUrl(false)
      // Pass true for retry to avoid flash
      await checkCloudVersion(true, signedOut)
    } catch (error) {
      console.error("Failed to reset URL:", error)
      setIsRetrying(false)
    }
  }

  const getStatusConfig = (): StatusConfig => {
    switch (state) {
      case "connection":
        return {
          icon: "wifi-off",
          iconColor: theme.colors.destructive,
          title: translate("versionCheck:connectionErrorTitle"),
          description: isUsingCustomUrl
            ? translate("versionCheck:connectionErrorCustomUrl")
            : translate("versionCheck:connectionErrorDescription"),
        }

      case "missingVersion":
        return {
          icon: "circle-x",
          iconColor: theme.colors.destructive,
          title: translate("versionCheck:missingVersionTitle"),
          description: translate("versionCheck:missingVersionDescription"),
        }

      case "outdated":
        return {
          icon: "download",
          iconColor: theme.colors.destructive,
          title: translate(canSkipUpdate ? "versionCheck:updateAvailableTitle" : "versionCheck:updateRequiredTitle"),
          description: translate(
            canSkipUpdate ? "versionCheck:updateAvailableDescription" : "versionCheck:updateRequiredDescription",
          ),
          // A managed workspace distributes the app through its own device
          // management and has no store link. Tell the user where updates
          // come from instead of leaving them on a screen with no action.
          ...(activeDeployment.kind === "workspace" && !updateUrl
            ? {
                description: translate("versionCheck:managedUpdateDescription", {
                  name: activeDeployment.manifest.displayName,
                }),
              }
            : {}),
        }

      default:
        return {
          icon: "circle-check",
          iconColor: theme.colors.primary,
          title: translate("versionCheck:upToDateTitle"),
          description: translate("versionCheck:upToDateDescription"),
        }
    }
  }

  // Effects
  useEffect(() => {
    console.log("INDEX: USE EFFECT: authLoading, isNavigationReady:", authLoading, isNavigationReady)
    if (authLoading || !isNavigationReady) return
    if (initStartedRef.current) return
    initStartedRef.current = true

    // A fresh install has not selected Mentra or a customer workspace yet.
    // Render the local selector without performing Mentra's cloud version call.
    if (!selectionResolved) {
      leaveBootTo("/auth/start")
      return
    }

    const init = async () => {
      console.log("INDEX: init()")
      // Runs beside the version check, which calls the same workspace Runtime.
      manifestRefreshRef.current = refreshWorkspaceManifest({
        isRunning: () => mantle.isInitialized(),
        reconcile: () => mantle.applyDeploymentUpdate(),
      }).then((outcome) => console.log(`INDEX: workspace manifest refresh: ${outcome}`))
      await checkCustomUrl()
      await checkCloudVersion()
    }
    init()
  }, [authLoading, isNavigationReady, selectionResolved])

  useEffect(() => {
    setAnimation("none")
  }, [])

  // Render
  if (state === "loading") {
    return (
      <Screen preset="fixed">
        <SplashVideo label={appBootExtraInfo ? bootPhase : undefined} />
      </Screen>
    )
  }

  const statusConfig = getStatusConfig()

  return (
    <Screen preset="fixed" safeAreaEdges={["bottom"]} extraAndroidInsets>
      <Header RightActionComponent={<MentraLogoStandalone />} />

      {/* Content */}
      <View className="flex-1 items-center justify-center px-6">
        {state === "outdated" ? (
          <MentraLogoStandalone width={100} height={48} />
        ) : (
          <Icon name={statusConfig.icon} size={64} color={statusConfig.iconColor} />
        )}
        <View className="h-6" />
        <Text text={statusConfig.title} className="font-semibold text-xl text-center" />
        <View className="h-2" />
        <Text text={statusConfig.description} className="text-sm text-center" style={{color: theme.colors.textDim}} />

        {/* Version info — only visible in super mode */}
        {state === "outdated" && superMode && localVersion && cloudVersion && (
          <>
            <View className="h-4" />
            <Text
              text={`v${localVersion} → v${cloudVersion}`}
              className="text-xs text-center"
              style={{color: theme.colors.textDim}}
            />
          </>
        )}
      </View>

      {/* Buttons */}
      <View className="gap-3">
        {state === "connection" && (
          <Button
            flexContainer
            onPress={() => checkCloudVersion(true)}
            text={isRetrying ? translate("versionCheck:retrying") : translate("versionCheck:retryConnection")}
            disabled={isRetrying}
            LeftAccessory={
              isRetrying ? () => <ActivityIndicator size="small" color={theme.colors.foreground} /> : undefined
            }
          />
        )}

        {state === "outdated" && updateUrl && (
          <Button
            flexContainer
            preset="primary"
            onPress={handleUpdate}
            disabled={isUpdating}
            tx={canSkipUpdate ? "versionCheck:update" : "versionCheck:updateRequiredButton"}
          />
        )}

        {state === "outdated" && !updateUrl && managedSupportUrl && (
          <Button flexContainer preset="primary" onPress={handleContactSupport} tx="versionCheck:contactSupport" />
        )}

        {(state === "connection" || state === "outdated") && isUsingCustomUrl && (
          <Button
            flexContainer
            onPress={handleResetUrl}
            tx={isRetrying ? "versionCheck:resetting" : "versionCheck:resetUrl"}
            preset="secondary"
            disabled={isRetrying}
            LeftAccessory={
              isRetrying ? () => <ActivityIndicator size="small" color={theme.colors.foreground} /> : undefined
            }
          />
        )}

        {((state === "connection" && !isBlockedByVersion) ||
          state === "missingVersion" ||
          (state === "outdated" && canSkipUpdate)) && (
          <Button flexContainer preset="secondary" onPress={checkLoggedIn} tx="versionCheck:continueAnyway" />
        )}
      </View>
    </Screen>
  )
}
