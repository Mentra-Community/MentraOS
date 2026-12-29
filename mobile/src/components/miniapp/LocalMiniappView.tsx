import {useCallback, useEffect, useRef, useState, type ComponentRef} from "react"
import {findNodeHandle, Platform, View} from "react-native"
import type {WebView} from "react-native-webview"

import {Text} from "@/components/ignite"
import {translate} from "@/i18n"
import {useAppTheme} from "@/contexts/ThemeContext"
import {useMiniappStartWait} from "@/hooks/useMiniappStartWait"
import {useStressTestStore} from "@/stores/stressTest"
import {useMiniappPresentationStore} from "@/stores/miniappLaunch"
import {useMiniappLinkOpenStore} from "@/stores/miniappLinkOpen"
import MiniappSplash from "@/components/miniapp/MiniappSplash"
import PageLoadBar, {type PageLoadBarEnd} from "@/components/miniapp/PageLoadBar"
import {reportMiniappLoadProgress} from "@/stores/miniappLoadProgress"
import {BgTimer, engine, isDevelopmentApp, SETTINGS, useSetting} from "@mentra/engine"
import {
  MiniappView,
  type MiniappChrome,
  type MiniappChromeEvent,
  type MiniappScreen,
  type MiniappViewHandle,
  type MiniappViewStatus,
} from "@mentra/engine/miniapp-view"
import {localMiniappRuntime, useAppStatusStore} from "@mentra/engine-host-internal"
import {useNavigationStore, type NavInterceptor} from "@/stores/navigation"
import CapsuleMenu from "@/effects/CapsuleMenu"
import {useGlassesReconnecting} from "@/components/home/DeviceStatus"
import {useRegisterCapsule} from "@/stores/capsule"
import {useSaferAreaInsets} from "@/contexts/SaferAreaContext"
import {useColumnEdge} from "@/stores/sideColumn"
import {getStreamPreviewCoordinator, STREAM_PREVIEW_BIND_TIMEOUT_MS} from "@/services/streamPreview"
import {
  applyWebStorageReport,
  openWebStorageKeeper,
  parseWebStorageReport,
  webStorageKeeperAfterLoad,
  type WebStorageKeeper,
} from "@/services/miniapps/webStorageKeeper"

/**
 * LocalMiniappView — the Mentra App's presentation of a local miniapp (a
 * development build included) around the engine's MiniappView: the splash, the
 * capsule, back handling, the stream preview binding and the kept
 * localStorage. The engine's view owns the WebView, the background launch and
 * the ready handshake; the always-on JSContext survives this component
 * unmounting.
 *
 * The <Compositor /> overlay mounts/unmounts it as a miniapp is
 * foregrounded/backgrounded, and owns the opening animation, back-swipe
 * gesture, and capsule button. This component drives the navigation store's
 * `forceGestureEnabled` flag from the WebView's history state so the
 * Compositor only arms its edge-swipe once the WebView is at page 0.
 */

const MAX_LOAD_ATTEMPTS = 10
/** Longest the screen stays plain once its page has painted, waiting for it to say it is ready. */
const PAINT_SETTLE_MS = 250

interface LocalMiniappViewProps {
  packageName: string
  appName?: string
  version?: string
  /** A development build (one installed from a local address): the splash says so. */
  devBuild?: boolean
  iconUrl?: string
  /** Called when the WebView's content process terminates / errors fatally. */
  onExit: () => void
  onClose: () => void
  onMinimize: () => void
  onShouldCapture?: () => void
  showCapsule?: boolean
  openingComplete?: boolean
  /** The page has drawn, or the screen says why it hasn't (a loading error, an update installing). */
  onPageShown?: () => void
}

function LocalMiniappView({
  packageName,
  appName,
  version,
  devBuild = false,
  iconUrl,
  onExit,
  onClose,
  onMinimize,
  onShouldCapture = () => undefined,
  showCapsule = false,
  openingComplete = false,
  onPageShown,
}: LocalMiniappViewProps) {
  const {theme} = useAppTheme()
  const insets = useSaferAreaInsets()
  const sideColumn = useColumnEdge()
  const glassesReconnecting = useGlassesReconnecting()

  const onExitRef = useRef(onExit)
  onExitRef.current = onExit

  // Read inside status handling without re-rendering the view on their own —
  // they're display-only (e.g. a store refresh resolving a lazy icon).
  const appNameRef = useRef(appName)
  appNameRef.current = appName

  const viewShotRef = useRef<ComponentRef<typeof View>>(null)
  const miniappViewRef = useRef<MiniappViewHandle | null>(null)
  const webViewRef = useRef<WebView | null>(null)
  const [webViewCanGoBack, setWebViewCanGoBack] = useState(false)
  // The host's copy of the screen's localStorage, and the keeper script this launch's WebView gets.
  const [storageKeeperScript, setStorageKeeperScript] = useState("")
  const storageKeeperRef = useRef<WebStorageKeeper | null>(null)
  const setStorageKeeper = useCallback((next: {keeper: WebStorageKeeper | null; script: string} | null) => {
    storageKeeperRef.current = next?.keeper ?? null
    setStorageKeeperScript(next?.script ?? "")
  }, [])
  // The keeper reported its load before the page's scripts run. Changing the injected script makes iOS remove and re-add
  // the WebView's message handler, which would lose a `ready` posted meanwhile, so the change waits for `ready`.
  const keeperLoadedRef = useRef(false)
  const pageReadyRef = useRef(false)
  const settleKeeperAfterLoad = useCallback(() => {
    const keeper = storageKeeperRef.current
    if (!keeperLoadedRef.current || !pageReadyRef.current || keeper?.session.mode !== "replace") return
    keeperLoadedRef.current = false
    setStorageKeeper(webStorageKeeperAfterLoad(keeper))
  }, [setStorageKeeper])
  const [devMode] = useSetting(SETTINGS.dev_mode.key)
  const updating = useMiniappStartWait(packageName) === "update"
  // Stream preview. For a CAMERA miniapp on Android the WebView is first rendered without its real
  // source: the preview's WebMessageListener only appears in documents that start loading after
  // it is installed, so the source is set once the binding resolves (or its timeout passes).
  const previewEligibleRef = useRef(false)
  // Native binds the first WebView under this view, so it wraps the miniapp's WebView alone.
  const previewHostRef = useRef<ComponentRef<typeof View>>(null)
  const previewBoundInstanceRef = useRef<WebView | null>(null)
  const [holdSource, setHoldSource] = useState(false)
  const holdSourceRef = useRef(holdSource)
  holdSourceRef.current = holdSource

  // Splash state, from the view's status: `ready` lifts it, a failure replaces
  // it with an error line, reload attempts label it in developer mode.
  const [ready, setReady] = useState(false)
  // The page's document has loaded: it is on screen from here, filling in as it renders, the way a browser shows one.
  const [painted, setPainted] = useState(false)
  const handlePainted = useCallback(() => setPainted(true), [])
  // Its document's first paint is often only its background, with the app drawing a few frames later; the screen
  // waits for the page to say it is ready (or a moment more) so it goes straight from plain colour to the app.
  const [paintSettled, setPaintSettled] = useState(false)
  useEffect(() => {
    if (!painted) {
      setPaintSettled(false)
      return
    }
    const timer = setTimeout(() => setPaintSettled(true), PAINT_SETTLE_MS)
    return () => clearTimeout(timer)
  }, [painted])
  // The page's load, 0 to 1, as its WebView reports it: the browser-style line along the top follows it to 90%,
  // and goes when the miniapp says ready.
  const [loadProgress, setLoadProgress] = useState(0)
  const [loadBarDone, setLoadBarDone] = useState(false)
  const handleLoadProgress = useCallback((progress: number) => {
    setLoadProgress(progress)
    reportMiniappLoadProgress(progress)
  }, [])
  const handleLoadBarFinished = useCallback(
    (end: PageLoadBarEnd) => {
      if (end === "fallback") console.warn(`LocalMiniappView: ${packageName} never said ready; load line gone anyway`)
      else console.log(`LocalMiniappView: ${packageName} ready; load line gone`)
      setLoadBarDone(true)
    },
    [packageName],
  )
  const linkSplashUp = useMiniappLinkOpenStore((state) => state.view !== null)
  const linkZooming = useMiniappLinkOpenStore((state) => state.zooming)
  // Until the page draws, the screen is one plain light grey, the same for every miniapp, like a browser's blank tab.
  const blankColor = theme.colors.primary_foreground
  const [loadAttempts, setLoadAttempts] = useState(0)
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined)
  const [contentRevealed, setContentRevealed] = useState(false)
  const handleSplashHidden = useCallback(() => {
    setContentRevealed(true)
    useMiniappPresentationStore.getState().setRevealedPackageName(packageName)
  }, [packageName])

  const handleStatus = useCallback(
    (status: MiniappViewStatus) => {
      if (status.state === "loading") {
        keeperLoadedRef.current = false
        pageReadyRef.current = false
        setReady(false)
        setPainted(false)
        setLoadProgress(0)
        setLoadBarDone(false)
        setErrorMessage(undefined)
        setLoadAttempts(status.attempt)
        return
      }
      if (status.state === "ready") {
        pageReadyRef.current = true
        settleKeeperAfterLoad()
        setReady(true)
        return
      }
      if (status.reason === "never_ready") {
        setErrorMessage(translate(devMode || devBuild ? "common:miniappNeverReady" : "common:miniappFailedToLoad"))
        return
      }
      if (status.reason === "load_timeout") {
        setErrorMessage(translate("common:miniappFailedToLoad"))
        return
      }
      if (status.reason !== "launch") {
        setErrorMessage(translate("common:miniappUiUnavailable"))
        return
      }
      const {error} = status
      // The age gate kept it from opening (MiniappAgeRestrictedError): the person answered the age question, or was
      // told why on the alert sheet. Close the screen instead of showing an error on it, while this miniapp is still
      // the one in front: a refusal that arrives after the person moved on leaves the screen they're on alone.
      // The same for a miniapp stopped while its start waited for its update check (MiniappStartCancelledError):
      // nothing started, and there is nothing to say.
      if (error.name === "MiniappAgeRestrictedError" || error.name === "MiniappStartCancelledError") {
        if (useAppStatusStore.getState().foregroundedPackage === packageName) engine.miniapps.clearForeground()
        return
      }
      // A build this Mentra App can't run says why on its screen, as its install would have; a development build too.
      if (error.name === "MiniappIncompatibleHostError") {
        console.warn(`LocalMiniappView: ${error.message}`)
        const {miniappName} = error as Error & {miniappName?: string}
        setErrorMessage(
          translate("miniappInstall:needsNewerApp", {name: miniappName || appNameRef.current || packageName}),
        )
        return
      }
      setErrorMessage(error.message)
    },
    [packageName, devBuild, devMode, settleKeeperAfterLoad],
  )

  // Every screen's localStorage: the host keeps a copy in the miniapp's data
  // partition, restores it before the page's own scripts and takes the page's
  // changes.
  const prepareScreen = useCallback(
    async (screen: MiniappScreen, checkpoint: () => void) => {
      const keeper = await openWebStorageKeeper({
        packageName,
        origin: screen.uiOrigin,
        previous: storageKeeperRef.current,
        checkpoint,
      })
      checkpoint()
      setStorageKeeper(keeper)
      const previewEligible = localMiniappRuntime.hasManifestPermission(packageName, "CAMERA")
      previewEligibleRef.current = previewEligible
      // Set before the view takes the screen, so the WebView's first render already has no source.
      setHoldSource(previewEligible && Platform.OS === "android")
    },
    [packageName, setStorageKeeper],
  )

  // Each (re)launch gets a fresh preview binding; the keeper stays with the
  // WebView that is still showing until the next launch replaces it.
  useEffect(() => {
    previewBoundInstanceRef.current = null
    return () => {
      getStreamPreviewCoordinator().viewDestroyed(packageName, "miniapp-unmounted")
    }
  }, [packageName, version])

  // The page changing its localStorage, which the host keeps a copy of.
  const handleMessage = useCallback(
    (data: string) => {
      const keeper = storageKeeperRef.current
      const report = keeper ? parseWebStorageReport(data, keeper) : null
      if (!keeper || !report) return false
      applyWebStorageReport(keeper, report)
      if (report.loaded) {
        keeperLoadedRef.current = true
        settleKeeperAfterLoad()
      }
      return true
    },
    [settleKeeperAfterLoad],
  )

  const {setForceGestureEnabled} = useNavigationStore.getState()

  // Use the same priority interceptor as OfflineAppHost (PR #3266).
  // The home screen remains mounted and can overwrite androidBackFn.
  const navigationActive = useRef(true)
  const beginExit = useCallback(() => {
    navigationActive.current = false
    onExitRef.current()
  }, [])
  const handleWebViewBack = useCallback(() => {
    if (miniappViewRef.current?.goBack()) return
    if (Platform.OS === "ios") onShouldCapture()
    else beginExit()
  }, [beginExit, onShouldCapture])
  const handleWebViewBackRef = useRef(handleWebViewBack)
  handleWebViewBackRef.current = handleWebViewBack
  useEffect(() => {
    if (Platform.OS !== "android") return
    // Register once per mount. Changing presentation callbacks during dismissal
    // must not reactivate the departing miniapp on the next screen.
    navigationActive.current = true
    const interceptor: NavInterceptor = {
      goBack: () => {
        if (!navigationActive.current) return false
        handleWebViewBackRef.current()
        return true
      },
      push: () => {
        if (navigationActive.current) beginExit()
        return false
      },
      replace: () => {
        if (navigationActive.current) beginExit()
        return false
      },
    }
    useNavigationStore.getState().setInterceptor(interceptor)
    return () => {
      navigationActive.current = false
      if (useNavigationStore.getState().interceptor === interceptor) {
        useNavigationStore.getState().setInterceptor(null)
      }
    }
  }, [beginExit])

  // Dynamically toggle the Compositor's left-edge swipe-to-back gesture based on
  // the WebView's navigation state (via the shared `forceGestureEnabled` flag):
  // - Page 0 (no history): enable the Compositor swipe so a back-swipe
  //   backgrounds the miniapp with the real iOS animation.
  // - Has history: disable the Compositor swipe so the WebView's own
  //   allowsBackForwardNavigationGestures handles in-webview back navigation.
  useEffect(() => {
    setForceGestureEnabled(!webViewCanGoBack)
    return () => setForceGestureEnabled(false)
  }, [webViewCanGoBack, setForceGestureEnabled])

  // The Back, action and tabs the page declares, which the capsule draws; a press goes back to the page.
  const [chrome, setChrome] = useState<MiniappChrome | undefined>(undefined)
  const pressChrome = useCallback((event: MiniappChromeEvent) => miniappViewRef.current?.pressChrome(event), [])

  useRegisterCapsule({
    packageName: packageName as string,
    viewShotRef,
    visibleOnRoutes: ["/intentionally-not-a-real-route"],
    chrome,
    onChromePress: pressChrome,
    onBackPress: handleWebViewBack,
    onClosePress: () => {
      navigationActive.current = false
      onClose()
    },
    onMinimizePress: () => {
      navigationActive.current = false
      onMinimize()
    },
  })

  const bindStreamPreview = useCallback(
    (instance: WebView) => {
      if (webViewRef.current !== instance) return
      // The WebView's own ref is an imperative handle, not a host component, so native is given
      // this wrapper's tag and walks down to the real WebView.
      const hostViewTag = previewHostRef.current ? findNodeHandle(previewHostRef.current) : null
      if (hostViewTag == null) {
        console.warn(`LocalMiniappView: no native tag for the stream-preview binding of ${packageName}`)
        setHoldSource(false)
        return
      }
      let released = false
      const release = () => {
        if (released) return
        released = true
        setHoldSource(false)
      }
      const timer = BgTimer.setTimeout(() => {
        console.warn(`LocalMiniappView: stream-preview bind for ${packageName} is slow; loading without it`)
        release()
      }, STREAM_PREVIEW_BIND_TIMEOUT_MS)
      // The native WebView is often not a child of this wrapper on the first tick, and a miss is
      // permanent: the coordinator keeps that failed binding and every later handshake is refused
      // as unsupported. Retry while this instance is still the mounted one.
      const retryDelaysMs = [0, 50, 150, 400, 800]
      const attempt = (index: number) => {
        if (released || webViewRef.current !== instance) return
        const tag = previewHostRef.current ? findNodeHandle(previewHostRef.current) : hostViewTag
        if (tag == null) {
          if (index + 1 < retryDelaysMs.length) BgTimer.setTimeout(() => attempt(index + 1), retryDelaysMs[index + 1])
          return
        }
        void getStreamPreviewCoordinator()
          .bindView({packageName, hostViewTag: tag})
          .then((result) => {
            if (webViewRef.current !== instance) return
            if (!result.available && index + 1 < retryDelaysMs.length) {
              BgTimer.setTimeout(() => attempt(index + 1), retryDelaysMs[index + 1])
              return
            }
            BgTimer.clearTimeout(timer)
            release()
            // Native answers from the WebView itself: a real document that loaded before the
            // listener existed has no port and needs this, while a held source never loaded one.
            if (result.installReloadRequired && webViewRef.current === instance) {
              getStreamPreviewCoordinator().noteInstallReload(packageName)
              instance.reload()
            }
          })
      }
      attempt(0)
    },
    [packageName],
  )

  const handleWebView = useCallback(
    (instance: WebView | null) => {
      webViewRef.current = instance
      // The WebView went away (held while the screen animates, or remounted). The next one must
      // also start without its source: binding a WebView whose document is already loading needs a
      // reload, and installing the listener then reloading a WebView that is mid-load, right after
      // the previous one was destroyed, crashes WebView natively (SIGSEGV in libwebviewchromium).
      // A remount in one commit attaches the new ref right after this one: hold only if none came.
      if (!instance) {
        if (previewEligibleRef.current && Platform.OS === "android") {
          queueMicrotask(() => {
            if (webViewRef.current === null) setHoldSource(true)
          })
        }
        return
      }
      if (!previewEligibleRef.current || previewBoundInstanceRef.current === instance) return
      previewBoundInstanceRef.current = instance
      // Next tick: React attaches refs child-first, so previewHostRef is still null right now.
      BgTimer.setTimeout(() => bindStreamPreview(instance), 0)
    },
    [bindStreamPreview],
  )

  const handleTerminate = useCallback(() => {
    getStreamPreviewCoordinator().documentEnded(packageName, "content_process_terminated")
    useStressTestStore.getState().recordEvent({packageName, at: Date.now(), kind: "terminate"})
    onExitRef.current()
  }, [packageName])

  const handleLoadError = useCallback(() => {
    useStressTestStore.getState().recordEvent({packageName, at: Date.now(), kind: "error"})
  }, [packageName])

  // Shown: the page has drawn, or the splash explains why it hasn't (the same cases as `explained` below).
  const pageShown = contentRevealed || !!errorMessage || updating || (loadAttempts > 0 && !!devMode)
  const onPageShownRef = useRef(onPageShown)
  onPageShownRef.current = onPageShown
  useEffect(() => {
    if (pageShown) onPageShownRef.current?.()
  }, [pageShown])

  if (!packageName) {
    return <Text text="Missing required parameters" />
  }

  // While the WebView is mounted but the miniapp hasn't sent `ready` yet,
  // show retry progress on the splash. Once ready, the splash hides; once
  // the retry budget is spent, errorMessage replaces the label.
  let connectingLabel = undefined
  if (loadAttempts > 0 && devMode && !errorMessage) {
    connectingLabel = `Loading… (attempt ${loadAttempts + 1} of ${MAX_LOAD_ATTEMPTS})`
  }
  // Before the miniapp starts, an update found as it opened installs behind the splash, which says so. The check
  // that finds it shows nothing: the splash looks as it always does.
  if (updating && !errorMessage) connectingLabel = translate("home:miniappUpdating")
  const explained = !!errorMessage || !!connectingLabel

  return (
    <View ref={viewShotRef} collapsable={false} className="flex-1" style={{backgroundColor: blankColor}}>
      {/* The splash uncovers the page and capsule together in the same fade. */}
      <View className="flex-1" style={{zIndex: 0}} pointerEvents={contentRevealed ? "auto" : "none"}>
        <View ref={previewHostRef} collapsable={false} className="flex-1" testID="stream-preview-host">
          <MiniappView
            ref={miniappViewRef}
            packageName={packageName}
            version={version}
            colorScheme={theme.isDark ? "dark" : "light"}
            safeAreaInsets={{
              top: insets.top,
              bottom: Platform.OS === "android" ? insets.bottom : 0,
              left: insets.left,
              right: insets.right,
            }}
            sideColumn={sideColumn}
            onStatus={handleStatus}
            onExit={handleTerminate}
            onCanGoBackChange={setWebViewCanGoBack}
            onChromeChange={setChrome}
            // The capsule's glasses icon while they reconnect, and the "Dev" pill beside a development build's capsule:
            // the page keeps clear of them as of the capsule.
            capsuleStatusButtons={capsuleStatusButtons(glassesReconnecting, isDevelopmentApp(packageName as string))}
            prepareScreen={prepareScreen}
            beforeContentScript={storageKeeperScript}
            holdSource={holdSource}
            onMessage={handleMessage}
            onWebView={handleWebView}
            onLoadError={handleLoadError}
            onPainted={handlePainted}
            onLoadProgress={handleLoadProgress}
            backgroundColor={blankColor}
            // The WebView is created once the zoom has ended and nothing moves: creating it mid-zoom drops its frames.
            holdWebView={!openingComplete || linkZooming}
          />
        </View>
      </View>
      {/* Until the page has drawn, the screen is its plain background, like a browser opening a page: no icon, no
          name, no spinner. Only a loading error, an update installing or a developer's retry says anything there. */}
      <MiniappSplash
        name={explained ? appName : undefined}
        iconUrl={explained ? iconUrl : undefined}
        bgColor={explained ? theme.colors.background : blankColor}
        // Gone, with no fade, as soon as the page has drawn anything: the page shows and fills in like a website's.
        // Only a loading error or an update installing keeps it up, saying so.
        isLoaded={explained ? ready && openingComplete : (painted && ready) || paintSettled}
        error={errorMessage}
        label={connectingLabel}
        devApp={explained && devBuild}
        disableFadeIn={true}
        fadeOutMs={explained ? undefined : 0}
        onHidden={handleSplashHidden}
      />
      {/* Over a link's screen, that screen's own line shows the same load; this one takes over where it was. */}
      {!loadBarDone && !explained && !linkSplashUp && (
        <PageLoadBar
          key={loadAttempts}
          progress={loadProgress}
          pageLoaded={painted}
          ready={ready}
          onFinished={handleLoadBarFinished}
        />
      )}
      {/* The capsule is on the screen from its first frame, above everything, as the way out. */}
      {showCapsule && <CapsuleMenu forceShow={true} />}
    </View>
  )
}

/**
 * How many capsule buttons' width beside the capsule's own the page must keep clear: the glasses' icon while they
 * reconnect (one), and a development build's "Dev" pill left of the capsule (two: the pill and its margin are about 48
 * points, more than one button's 40).
 */
export const DEV_CHIP_CAPSULE_BUTTONS = 2
export function capsuleStatusButtons(glassesReconnecting: boolean, devBuild: boolean): number {
  return (glassesReconnecting ? 1 : 0) + (devBuild ? DEV_CHIP_CAPSULE_BUTTONS : 0)
}

export default LocalMiniappView
