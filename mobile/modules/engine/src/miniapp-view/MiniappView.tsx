/**
 * MiniappView — a miniapp's screen: its UI WebView, wired to the miniapp's
 * background running in the engine.
 *
 * Mounting it opens the miniapp: the launcher starts its background context
 * (idempotent; a context that already runs is reused, and one that doesn't run
 * yet waits for its update check first, see `engine.miniapps.startWait`) and
 * the view loads the screen the launcher resolves, from the package's own
 * origin. The view injects the miniapp globals and the mentra-ui shim, binds
 * the WebView to the UI router, keeps the binding fresh across app resumes,
 * and gates `ready` on the page's own `mentra.ready()`. Unmounting it closes
 * the screen only: the background keeps running until
 * `engine.miniapps.stop()`. The screen follows the registry: once another build
 * of the package installs (an update, or a developer's save), it opens from
 * that build.
 *
 * Installed screens need the patched react-native-webview the Mentra App ships
 * (its `miniappOrigin` prop serves the bundle from the package's own origin).
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
} from "react"
import {AppState, Keyboard, Linking, Platform, useWindowDimensions, View} from "react-native"
import {WebView, type WebViewMessageEvent, type WebViewProps} from "react-native-webview"

import {getConfigValues} from "../runtime/bootstrap"
import appRegistry from "../services/AppRegistry"
import devServerBridge from "../services/DevServerBridge"
import {fleetEvents} from "../services/fleet/fleetEvents"
import localMiniappRuntime from "../services/LocalMiniappRuntime"
import {buildMentraUiShim, MENTRA_UI_PAGE_STARTED, MENTRA_UI_REPEAT_PAGE_LOADED_SCRIPT} from "../services/mentraUiShim"
import {miniappLauncher} from "../services/MiniappLauncher"
import {recordMiniappScreenOrigin} from "../services/miniappScreenOrigin"
import {getMiniappEngine} from "../services/MiniappEngine"
import {
  MINIAPP_CHROME_CAPABILITY,
  miniappChromeEventScript,
  NO_MINIAPP_CHROME,
  parseMiniappChrome,
  sameMiniappChrome,
  type MiniappChrome,
  type MiniappChromeAction,
  type MiniappChromeEvent,
} from "../utils/miniappChrome"

/**
 * Each miniapp's actions as it last declared any, for as long as the app runs: a new document of it, and its screen
 * opened again, start with them (a page that declares none, such as its Settings, doesn't make the miniapp forget them).
 */
const rememberedActions = new Map<string, MiniappChromeAction[]>()

/** How long a press held for a document that hasn't declared waits, once its page has loaded, before it goes anyway. */
const HELD_PRESS_GRACE_MS = 600
/** How long a held press is kept at most, for a page that never loads. */
const HELD_PRESS_MAX_MS = 5000

/** Tests only: forget every miniapp's remembered actions. */
export function forgetMiniappActionsForTests(): void {
  rememberedActions.clear()
}

/** The chrome a new document starts with: no Back or tabs, and the miniapp's remembered actions. */
function startingChrome(packageName: string): MiniappChrome {
  const actions = rememberedActions.get(packageName)
  return actions ? {...NO_MINIAPP_CHROME, actions} : NO_MINIAPP_CHROME
}
import {
  buildMiniappGlobalsScript,
  buildMiniappLayoutUpdateScript,
  type MiniappColorScheme,
  type MiniappSafeArea,
  type MiniappSideColumn,
} from "../utils/miniappGlobals"
import {
  MINIAPP_HOST_CAPABILITIES,
  MINIAPP_KEYBOARD_CAPABILITY,
  miniappKeyboardUpdateScript,
} from "../utils/miniappGlobalsScript"
import {BgTimer} from "../utils/timers"
import {packageNameOfApp} from "../services/miniappAppId"
import {miniappHistoryBridge} from "./historyBridge"
import {decideMiniappNavigation, miniappOriginWhitelist} from "./miniappNavigation"
import {keyboardInset, type KeyboardFrame} from "./keyboardInset"
import {getWebViewLoadErrorDiagnostics} from "./webViewLoadErrorDiagnostics"

// Ready-handshake tuning (see readyTimerRef). Reloads only retry a page the shim reached late or not at all.
const READY_TIMEOUT_MS = 5000
const MAX_LOAD_ATTEMPTS = 10

const NO_INSETS: MiniappSafeArea = {top: 0, bottom: 0, left: 0, right: 0}
// Whether the host tells the page where the keyboard is: on iOS only (see `tellKeyboard`).
const TELLS_KEYBOARD = Platform.OS === "ios"

/** The screen the launcher resolved for this view, before the WebView loads it. */
export interface MiniappScreen {
  /** Where the screen loads from: the origin the Mentra App serves the bundle from. */
  uiUri: string
  uiOrigin: string
  /** The bundle on disk the origin serves, under `uiOriginName`. */
  uiRootDir: string
  uiOriginName: string
  /**
   * The miniapp's own files directory (its blobs, such as its photos), which the same origin serves under
   * /.mentra/files/. Null when it can't be opened.
   */
  uiFilesDir: string | null
  /** A development build: one installed from a local address. */
  devBuild: boolean
}

export type MiniappViewStatus =
  /** Opening. `attempt` counts the reloads of a page whose shim never arrived. */
  | {state: "loading"; attempt: number}
  /** The page called `mentra.ready()` and its background released it. */
  | {state: "ready"}
  /**
   * The launch threw (the launcher's error, such as an age gate, a build this host can't run, or a miniapp stopped
   * while its start waited for its update check).
   */
  | {state: "failed"; reason: "launch"; error: Error}
  /**
   * `no_screen`: the miniapp has no screen to load. `never_ready`: the page loaded but never called
   * `mentra.ready()`. `load_timeout`: the page never reached the shim in any attempt.
   */
  | {state: "failed"; reason: "no_screen" | "never_ready" | "load_timeout"}

export interface MiniappViewHandle {
  /** Go back in the screen's own history; false when it has none. */
  goBack(): boolean
  /** Tell the page one of the controls it declared (`onChromeChange`) was pressed. */
  pressChrome(event: MiniappChromeEvent): void
}

export interface MiniappViewProps {
  packageName: string
  version?: string
  colorScheme?: MiniappColorScheme
  /** Insets the page should keep clear; the WebView fills the view edge to edge. */
  safeAreaInsets?: MiniappSafeArea
  /**
   * The side whose status column holds the host's controls (iPhone Duo's, as the system reports it), so the page leaves
   * no room for a capsule over it; absent or null where the host draws its capsule over the page.
   */
  sideColumn?: MiniappSideColumn
  onStatus?: (status: MiniappViewStatus) => void
  /** The screen's content process ended; it closes and nothing restarts it until it is opened again. */
  onExit?: () => void
  /** Whether the screen has history of its own to go back through. */
  onCanGoBackChange?: (canGoBack: boolean) => void
  /**
   * The Back, actions and tabs the page declares, for a host that draws them (the Mentra App's capsule): giving this
   * tells the page so, and it then draws none of them itself. Each call replaces the last. A new document (as its
   * shim announces, `MENTRA_UI_PAGE_STARTED`) starts with no Back and no tabs, and with the actions the miniapp last
   * declared (`rememberedActions`), so the capsule's buttons don't go and come back as its pages load.
   */
  onChromeChange?: (chrome: MiniappChrome) => void
  /**
   * How many buttons of its own the host has in the capsule beside the page's actions (such as the glasses' status),
   * which the page's header keeps clear of too.
   */
  capsuleStatusButtons?: number
  /**
   * Runs once the launcher resolved the screen, before the WebView loads it. `checkpoint` throws once this launch
   * is superseded.
   */
  prepareScreen?: (screen: MiniappScreen, checkpoint: () => void) => Promise<void>
  /** Injected before everything else in each document, such as the page's kept localStorage. */
  beforeContentScript?: string
  /** Mount the WebView without loading the screen yet. */
  holdSource?: boolean
  /** Sees every message from the page first; returning true consumes it. */
  onMessage?: (data: string) => boolean
  /** The WebView instance as it mounts and unmounts. */
  onWebView?: (webView: WebView | null) => void
  onLoadError?: () => void
  /**
   * The page's document finished loading, so the WebView has drawn something of it: a host shows the page from here,
   * the way a browser does, and lets it fill in as it renders. Once per document; not for a held source.
   */
  onPainted?: () => void
  /**
   * How far the page's document has loaded, 0 to 1, as the WebView reports it: what a browser's progress line shows.
   * Not for a held source.
   */
  onLoadProgress?: (progress: number) => void
  /** What the WebView shows before its page has drawn anything, such as the colour the page drew last time. */
  backgroundColor?: string
  /**
   * Launch the miniapp and create its WebView only once this turns false: both put work on the UI thread, which a
   * host keeps out of its screen's entrance animation.
   */
  holdWebView?: boolean
}

export const MiniappView = forwardRef<MiniappViewHandle, MiniappViewProps>(function MiniappView(
  {
    packageName,
    version,
    colorScheme = "light",
    safeAreaInsets = NO_INSETS,
    sideColumn = null,
    onStatus,
    onExit,
    onCanGoBackChange,
    onChromeChange,
    capsuleStatusButtons,
    prepareScreen,
    beforeContentScript = "",
    holdSource = false,
    onMessage,
    onWebView,
    onLoadError,
    onPainted,
    onLoadProgress,
    backgroundColor,
    holdWebView = false,
  },
  ref,
) {
  // Callbacks are read through refs so a host re-render never relaunches the miniapp.
  const callbacks = useRef({
    onStatus,
    onExit,
    onCanGoBackChange,
    onChromeChange,
    prepareScreen,
    onMessage,
    onWebView,
    onLoadError,
    onPainted,
    onLoadProgress,
  })
  callbacks.current = {
    onStatus,
    onExit,
    onCanGoBackChange,
    onChromeChange,
    prepareScreen,
    onMessage,
    onWebView,
    onLoadError,
    onPainted,
    onLoadProgress,
  }
  const drawsChrome = !!onChromeChange
  // What the page declared last. Its actions are the capsule's first buttons, which the page's header keeps clear of.
  const chromeRef = useRef<MiniappChrome>(NO_MINIAPP_CHROME)
  const [capsuleActions, setCapsuleActions] = useState(0)
  // A host that draws the chrome always has its "…" button, which stands for one of the actions: a new document's
  // globals count it before the page has declared anything.
  const startingCapsuleButtons = drawsChrome ? 1 : 0
  const capsuleButtons = Math.max(startingCapsuleButtons, capsuleActions) + (capsuleStatusButtons ?? 0)
  // Whether the current document has declared its chrome yet; presses for it wait until it has (`pressChrome`).
  const declaredRef = useRef(false)
  const pendingPresses = useRef<MiniappChromeEvent[]>([])
  const heldPressTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  // How many documents have started in the WebView (`MENTRA_UI_PAGE_STARTED`).
  const [documentStarts, setDocumentStarts] = useState(0)
  const setChrome = useCallback((chrome: MiniappChrome) => {
    if (sameMiniappChrome(chromeRef.current, chrome)) return
    chromeRef.current = chrome
    setCapsuleActions(chrome.actions.length)
    callbacks.current.onChromeChange?.(chrome)
  }, [])
  const holdSourceRef = useRef(holdSource)
  holdSourceRef.current = holdSource
  // The launch's own work (its state updates, a storage reader's WebView) waits while the WebView is held, too: each
  // update commits on the UI thread, in the middle of the host's entrance animation.
  const holdWebViewRef = useRef(holdWebView)
  holdWebViewRef.current = holdWebView
  const webViewReleased = useRef<Array<() => void>>([])
  useEffect(() => {
    if (holdWebView) return
    const waiting = webViewReleased.current
    webViewReleased.current = []
    for (const resolve of waiting) resolve()
  }, [holdWebView])

  const webViewRef = useRef<WebView | null>(null)
  const appStateRef = useRef(AppState.currentState)
  const spaDepth = useRef(0)
  const nativeCanGoBack = useRef(false)
  const [screen, setScreen] = useState<MiniappScreen | null>(null)
  const screenRef = useRef(screen)
  screenRef.current = screen
  // The bundle root the screen shows, to tell whether another build installed.
  const screenRootRef = useRef<string | null>(null)
  screenRootRef.current = screen?.uiRootDir ?? null
  // Bumped when another build of the package installed, to open the screen from it.
  const [buildRevision, setBuildRevision] = useState(0)

  // ----- Load-state tracking -------------------------------------------------
  //
  // The `ready` handshake has exactly one source of truth: `connected`.
  // onLoadEnd only means the WebView painted — not that the miniapp UI JS
  // mounted and called mentra.ready(). After each load we arm a timer; if no
  // `ready` envelope arrives within READY_TIMEOUT_MS, a page that announced
  // `page_loaded` (the shim only does so when it ran before the page's
  // scripts) never called mentra.ready() and fails at once. Any other page
  // lost the shim injection race: reload it, up to MAX_LOAD_ATTEMPTS total,
  // then give up with an error.
  //
  //   connected     — state; with uiReleased, reports `ready`.
  //   connectedRef  — ref mirror read inside handleLoadEnd and the ready
  //                   timer. WebView events (onMessage `ready`, a trailing
  //                   onLoadEnd) can land in the same bridge flush, before a
  //                   re-render refreshes closures — a captured stale
  //                   `connected=false` there would arm a timer that later
  //                   reloads an already-live miniapp.
  //   attemptsRef   — the reload counter the timer reads/bumps.
  //   readyTimerRef — the pending ready-timeout timer, if any.
  //   pageLoadedRef — the shim announced `page_loaded` for the current document.
  //                   A new document's shim ends it (`page_started`). So does
  //                   a load start, which a document the shim never reaches
  //                   still gets; Android reports one for a navigation inside
  //                   a page too, so the document is asked to say it again.
  const [connected, setConnected] = useState(false)
  const connectedRef = useRef(false)
  // The UI router holds this UI for its background until the background's init
  // settles: its session.ui handlers may not exist before.
  const [uiReleased, setUiReleased] = useState(false)
  const attemptsRef = useRef(0)
  const readyTimerRef = useRef<number | null>(null)
  const pageLoadedRef = useRef(false)

  const report = useCallback((status: MiniappViewStatus) => callbacks.current.onStatus?.(status), [])

  const clearReadyTimer = useCallback(() => {
    if (readyTimerRef.current) {
      BgTimer.clearTimeout(readyTimerRef.current)
      readyTimerRef.current = null
    }
  }, [])

  // The miniapp sent `ready` — handshake complete, stop any pending retry.
  const markConnected = useCallback(() => {
    connectedRef.current = true
    setConnected(true)
    clearReadyTimer()
  }, [clearReadyTimer])

  useEffect(() => {
    if (connected && uiReleased) report({state: "ready"})
  }, [connected, uiReleased, report])

  const fail = useCallback(
    (status: MiniappViewStatus & {state: "failed"}) => {
      console.warn(`MiniappView: ${packageName} failed (${status.reason})`)
      clearReadyTimer()
      report(status)
    },
    [packageName, clearReadyTimer, report],
  )

  const refreshUiBinding = useCallback(
    (reason: string, log = true, probeBackground = false) => {
      const mj = getMiniappEngine()
      if (!mj?.uiRouter.isBound(packageName)) return
      if (log) console.log(`MiniappView: refreshing UI bridge for ${packageName} (${reason})`)
      mj.uiRouter.notifyReopen(packageName)
      if (probeBackground) {
        // Returning from the Wi-Fi panel (or any system overlay) during a SoftAP join
        // often takes the WebView longer than 2.5s to pong. Killing Mentra-Call then
        // respawns it into a Cloudflare restore that tears the SoftAP listener down.
        mj.router.probeForegroundLiveness(packageName, reason, reason === "app-active" ? 12_000 : undefined)
      }
    },
    [packageName],
  )

  // Fresh handshake + retry budget — used on every (re)launch, a new build's included.
  const resetLoadState = useCallback(() => {
    connectedRef.current = false
    setConnected(false)
    pageLoadedRef.current = false
    attemptsRef.current = 0
    clearReadyTimer()
    report({state: "loading", attempt: 0})
  }, [clearReadyTimer, report])

  // On return to the foreground, probe the background's liveness and re-announce the mounted UI:
  // WebView frames can be missed while the app was suspended, and miniapps hydrate from their
  // session.ui.onOpen snapshot.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (nextState) => {
      const prevState = appStateRef.current
      appStateRef.current = nextState
      if (prevState !== "active" && nextState === "active") refreshUiBinding("app-active", true, true)
    })
    return () => sub.remove()
  }, [refreshUiBinding])

  // A held press goes to the page once it has declared (`handleMessage`), or once it has loaded and had
  // `HELD_PRESS_GRACE_MS` to: then it is listening, whatever it declared. Dropped after `HELD_PRESS_MAX_MS`.
  const holdPress = useCallback((since: number) => {
    clearTimeout(heldPressTimer.current)
    heldPressTimer.current = setTimeout(() => {
      if (!pendingPresses.current.length) return
      const waited = Date.now() - since
      if (waited > HELD_PRESS_MAX_MS) {
        pendingPresses.current = []
        return
      }
      if (!pageLoadedRef.current && !connectedRef.current) {
        holdPress(since)
        return
      }
      const waiting = pendingPresses.current
      pendingPresses.current = []
      for (const event of waiting) webViewRef.current?.injectJavaScript(miniappChromeEventScript(event))
    }, HELD_PRESS_GRACE_MS)
  }, [])

  useImperativeHandle(
    ref,
    () => ({
      goBack: () => {
        if (!webViewRef.current) return false
        if (spaDepth.current > 0) {
          webViewRef.current.injectJavaScript("window.history.back(); true;")
          return true
        }
        if (nativeCanGoBack.current) {
          webViewRef.current.goBack()
          return true
        }
        return false
      },
      pressChrome: (event) => {
        // A document that hasn't declared yet may not be listening for presses: this one waits until it has, or until
        // the page has loaded and had a moment to (`HELD_PRESS_GRACE_MS`). A page whose SDK doesn't post the same
        // declaration twice never declares again in its document, so waiting for a declaration alone could hold the
        // press for good, and "…" would do nothing.
        if (!declaredRef.current) {
          pendingPresses.current = [event]
          holdPress(Date.now())
          return
        }
        webViewRef.current?.injectJavaScript(miniappChromeEventScript(event))
      },
    }),
    [],
  )

  // A miniapp's screen opens with the actions it last declared, before its page has said anything.
  useEffect(() => {
    declaredRef.current = false
    pendingPresses.current = []
    setChrome(startingChrome(packageName))
  }, [packageName, setChrome])
  useEffect(() => () => clearTimeout(heldPressTimer.current), [])

  useEffect(() => {
    // Fresh attempt budget per (re)launch — a re-foreground / new package
    // restarts the ready handshake and reload-retry loop from scratch.
    resetLoadState()
    setUiReleased(false)

    let superseded = false
    // RN's AbortSignal doesn't reliably ship throwIfAborted(), so roll our own.
    const checkpoint = () => {
      if (superseded) throw Object.assign(new Error("launch superseded"), {name: "AbortError"})
    }

    const launch = async (): Promise<void> => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      if (holdWebViewRef.current) await new Promise<void>((resolve) => webViewReleased.current.push(resolve))
      checkpoint()
      // The launcher resolves the bundle, reads the manifest and spawns the
      // background context; it is idempotent, so a re-foreground of a live
      // miniapp only rebuilds this WebView half. A context this spawns is the
      // person opening the miniapp's screen: a user launch to Fleet.
      const result = await miniappLauncher.ensureRunning(packageName, {version}, {trigger: "user"})
      // Superseded while spawning: leave the context alive (it keeps running
      // across UI close) but don't touch UI state for a view we no longer show.
      checkpoint()
      setUiReleased(!getMiniappEngine()?.uiRouter.isUiHeld(packageName))
      const next: MiniappScreen | null =
        result.uiUri && result.uiOrigin && result.uiRootDir && result.uiOriginName
          ? {
              ...result,
              uiUri: result.uiUri,
              uiOrigin: result.uiOrigin,
              uiRootDir: result.uiRootDir,
              uiOriginName: result.uiOriginName,
              // Asked once the context is registered: its build kind decides which data partition holds its files.
              uiFilesDir: localMiniappRuntime.ownFilesDirectoryUri(packageName),
            }
          : null
      if (next) await callbacks.current.prepareScreen?.(next, checkpoint)
      checkpoint()
      // The screen about to load decides where the miniapp's own files get their URLs: a miniapp that keeps
      // running can reopen on another one, such as a new version. The launcher's record from the spawn stands
      // until a screen opens.
      if (next) recordMiniappScreenOrigin(packageName, next.uiOrigin)
      // Set unconditionally: clearing a screen the launcher no longer resolves
      // keeps the WebView from showing a stale URL.
      setScreen(next)
      // No WebView means no ready event or timeout can report anything.
      if (!next) fail({state: "failed", reason: "no_screen"})
    }

    launch().catch((error: Error) => {
      if (superseded || error.name === "AbortError") return
      fail({state: "failed", reason: "launch", error})
    })

    return () => {
      superseded = true
      clearReadyTimer()
      getMiniappEngine()?.uiRouter.unbindWebView(packageName)
      devServerBridge.setInspectTarget(packageName, null)
    }
  }, [packageName, version, buildRevision, resetLoadState, clearReadyTimer, fail])

  useEffect(
    () =>
      getMiniappEngine()?.uiRouter.onUiReleased((releasedPackage) => {
        if (releasedPackage === packageName) setUiReleased(true)
      }),
    [packageName],
  )

  // Bind the UI router on ref attach so mentra.send/on routes outbound messages
  // through injectJavaScript. The launch effect's cleanup unbinds it, so closing
  // the screen fires UI_CLOSE on the background side.
  const handleRef = useCallback(
    (instance: WebView | null) => {
      webViewRef.current = instance
      callbacks.current.onWebView?.(instance)
      if (!instance) return
      getMiniappEngine()?.uiRouter.bindWebView(packageName, (js: string) => {
        try {
          instance.injectJavaScript(js)
        } catch (e) {
          console.warn(`MiniappView: inject failed for ${packageName}:`, e)
        }
      })
      BgTimer.setTimeout(() => {
        if (webViewRef.current === instance) refreshUiBinding("bind", false, true)
      }, 250)
    },
    [packageName, refreshUiBinding],
  )

  const setCanGoBack = useCallback((canGoBack: boolean) => callbacks.current.onCanGoBackChange?.(canGoBack), [])

  const handleMessage = useCallback(
    (event: WebViewMessageEvent) => {
      const data = event.nativeEvent.data
      if (callbacks.current.onMessage?.(data)) return
      try {
        const message = JSON.parse(data)
        if (message.type === "mentra_history" && Number.isInteger(message.depth) && message.depth >= 0) {
          spaDepth.current = message.depth
          setCanGoBack(message.depth > 0 || nativeCanGoBack.current)
          return
        }
        if (message.type === MENTRA_UI_PAGE_STARTED) {
          // A new document has declared nothing yet and has not loaded. Its shim says so, not the WebView's load
          // start: Android reports one for every navigation inside a page, after the page has declared again.
          pageLoadedRef.current = false
          declaredRef.current = false
          setChrome(startingChrome(packageName))
          setDocumentStarts((starts) => starts + 1)
          return
        }
        if (message.type === "page_loaded") {
          pageLoadedRef.current = true
          return
        }
        const chrome = parseMiniappChrome(message)
        if (chrome) {
          if (!callbacks.current.onChromeChange) return
          if (chrome.actions.length) rememberedActions.set(packageName, chrome.actions)
          setChrome(chrome)
          declaredRef.current = true
          clearTimeout(heldPressTimer.current)
          const waiting = pendingPresses.current
          pendingPresses.current = []
          for (const event of waiting) webViewRef.current?.injectJavaScript(miniappChromeEventScript(event))
          return
        }
        if (forwardDevtools(packageName, screenRef.current?.devBuild === true, webViewRef.current, message)) return
      } catch {
        /* Other envelopes are handled by the UI router. */
      }
      // Observe the miniapp's `ready` envelope (posted by mentra.ready() in the
      // shim): the real "UI mounted and bridge wired up" signal. Only observed;
      // it still flows on to routeFromWebView, which fires UI_OPEN.
      if (!connectedRef.current && isReadyEnvelope(data)) markConnected()
      if (forwardWebViewDevLog(packageName, data)) return
      getMiniappEngine()?.uiRouter.routeFromWebView(packageName, data)
    },
    [packageName, markConnected, setCanGoBack, setChrome],
  )

  // The miniapp's own document stays on its origin; frames may show web content;
  // a top-level link elsewhere opens in the system browser.
  const uiOrigin = screen?.uiOrigin ?? null
  const handleShouldStartLoad = useCallback<NonNullable<WebViewProps["onShouldStartLoadWithRequest"]>>(
    (request) => {
      if (!uiOrigin) return false
      const isHostLink = (url: string) => getConfigValues().isHostLink?.(url) === true
      const decision = decideMiniappNavigation(request, uiOrigin, isHostLink)
      if (decision === "open_externally") {
        Linking.openURL(request.url).catch((e) =>
          console.warn(`MiniappView: couldn't open a link from ${packageName}`, e),
        )
      } else if (decision === "refuse") {
        console.warn(
          `MiniappView: ${packageName} navigation refused (${request.isTopFrame === false ? "frame" : "top"})`,
        )
      }
      return decision === "load"
    },
    [packageName, uiOrigin],
  )

  const handleNavStateChange = useCallback(
    ({canGoBack}: {canGoBack: boolean}) => {
      nativeCanGoBack.current = canGoBack
      setCanGoBack(canGoBack || spaDepth.current > 0)
    },
    [setCanGoBack],
  )

  // A new document (a reload, a new build, the held source arriving) has not
  // heard from its own shim yet, and may never: forget that the last one
  // loaded. Android reports a load start for a navigation inside a page too,
  // where the document stays, so a document that had loaded is asked to say so
  // again: forgetting it would reload a page that only never called
  // mentra.ready(). Its DevTools link stays: a load start can also come after
  // a new page has already announced its agent, which replaces the link anyway.
  const handleLoadStart = useCallback(() => {
    if (!pageLoadedRef.current) return
    pageLoadedRef.current = false
    webViewRef.current?.injectJavaScript(MENTRA_UI_REPEAT_PAGE_LOADED_SCRIPT)
  }, [])

  // onLoadEnd means the WebView painted, not that the miniapp is ready. Arm a
  // timer; if the `ready` envelope hasn't arrived by READY_TIMEOUT_MS and the
  // shim announced `page_loaded`, the page never called mentra.ready() and a
  // reload would only repeat that. Otherwise the shim ran late or not at all:
  // count a failed attempt and reload, up to MAX_LOAD_ATTEMPTS, then fail.
  //
  // The attempt counter is bumped only when a timer actually fires without
  // `ready` — NOT on every onLoadEnd. A single page load can fire onLoadEnd
  // several times (redirects, SPA history changes, sub-frame loads); each of
  // those just re-arms the timer.
  const handleLoadProgress = useCallback<NonNullable<WebViewProps["onLoadProgress"]>>((event) => {
    if (holdSourceRef.current) return
    callbacks.current.onLoadProgress?.(event.nativeEvent.progress)
  }, [])

  const handleLoadEnd = useCallback(() => {
    // The placeholder document shown while the source is held is not the miniapp.
    if (holdSourceRef.current) return
    callbacks.current.onPainted?.()
    if (connectedRef.current) return
    clearReadyTimer()
    readyTimerRef.current = BgTimer.setTimeout(() => {
      readyTimerRef.current = null
      if (connectedRef.current) return
      if (pageLoadedRef.current) {
        devServerBridge.forwardLog(
          packageName,
          "error",
          [
            "The page loaded but never called mentra.ready(). Wrap the app in <MentraProvider>, or call mentra.ready() once it has mounted.",
          ],
          Date.now(),
          "ui",
        )
        fail({state: "failed", reason: "never_ready"})
        return
      }
      // A real "ready never arrived" timeout — this counts as one attempt.
      const attempt = attemptsRef.current + 1
      attemptsRef.current = attempt
      if (attempt >= MAX_LOAD_ATTEMPTS) {
        fail({state: "failed", reason: "load_timeout"})
        return
      }
      console.log(`MiniappView: reloading, attempt ${attempt} of ${MAX_LOAD_ATTEMPTS}`)
      report({state: "loading", attempt})
      try {
        webViewRef.current?.reload()
      } catch (e) {
        console.warn(`MiniappView: reload(${packageName}) failed:`, e)
      }
    }, READY_TIMEOUT_MS)
  }, [packageName, clearReadyTimer, fail, report])

  const handleTerminate = useCallback(() => {
    // Fleet: the miniapp's screen crashed and closes; nothing restarts it until the person opens it again.
    const versionName = localMiniappRuntime.installedVersionOf(packageName)
    fleetEvents.crash({
      packageName,
      ...(versionName ? {versionName} : {}),
      surface: "webview",
      category: "content_process_terminated",
      outcome: "closed",
      crashesInWindow: 1,
    })
    callbacks.current.onExit?.()
  }, [packageName])

  const handleError = useCallback<NonNullable<WebViewProps["onError"]>>(
    (event) => {
      console.warn(`[MiniappView:${packageName}] WebView load error`, getWebViewLoadErrorDiagnostics(event.nativeEvent))
      callbacks.current.onLoadError?.()
    },
    [packageName],
  )

  // What is installed is what runs: when another build of the package commits (an update, or a developer's save,
  // which restarts the background too), the launch above reruns and opens the screen from the new build; its bundle
  // root remounts the WebView. An install that left this package's build as it was keeps the screen.
  useEffect(
    () =>
      appRegistry.subscribe(() => {
        const version = appRegistry.peekActiveVersion(packageName)
        const root = version ? appRegistry.getBundleDir(packageName, version) : undefined
        if (!root || !screenRootRef.current || root === screenRootRef.current) return
        setBuildRevision((revision) => revision + 1)
      }),
    [packageName],
  )

  const {top, bottom, left, right} = safeAreaInsets
  const {width: windowWidth, height: windowHeight} = useWindowDimensions()
  const devBuild = screen?.devBuild === true

  // The globals above are injected once, when a page loads. A foldable folding or unfolding, or the phone rotating,
  // changes the window and its insets under a page that stays loaded: tell it its new geometry.
  const layoutRef = useRef<string | null>(null)
  const layoutDocumentRef = useRef(0)
  useEffect(() => {
    const geometry = [top, bottom, left, right, windowWidth, windowHeight]
    const layout = [...geometry, capsuleButtons, sideColumn].join(",")
    // A document that has just started knows what its injected globals said: this geometry and a capsule of its own
    // buttons ("…" with a host that draws the chrome). Its page can have declared actions already, in the same update
    // that announced the document.
    const previous =
      layoutDocumentRef.current === documentStarts
        ? layoutRef.current
        : [...geometry, startingCapsuleButtons, sideColumn].join(",")
    layoutDocumentRef.current = documentStarts
    layoutRef.current = layout
    if (previous === null || previous === layout) return
    webViewRef.current?.injectJavaScript(
      buildMiniappLayoutUpdateScript({
        safeAreaInsets: {top, bottom, left, right},
        webviewFillsStatusBar: true,
        capsuleButtons,
        sideColumn,
      }),
    )
  }, [
    top,
    bottom,
    left,
    right,
    windowWidth,
    windowHeight,
    capsuleButtons,
    startingCapsuleButtons,
    sideColumn,
    documentStarts,
  ])

  // The keyboard. On iPhone the web view keeps its size under it, and WebKit doesn't reliably tell the page how much
  // it covers (its visual viewport stays as it was), so a page can't keep its input above it alone: the host says how
  // much of the web view the keyboard covers, as the keyboard starts to move, with how long it takes. On Android the
  // window, and the web view with it, shrinks to above the keyboard (adjustResize), which the page sees as its own
  // size: nothing to tell it.
  const frameRef = useRef<ComponentRef<typeof View>>(null)
  const keyboardRef = useRef<KeyboardFrame | null>(null)
  // What the current document was last told: a new one has been told nothing.
  const toldInsetRef = useRef(0)
  const tellKeyboard = useCallback((duration: number) => {
    const frame = frameRef.current
    if (!frame) return
    frame.measureInWindow((_x, y, _width, height) => {
      const inset = keyboardInset({y, height}, keyboardRef.current)
      if (inset === toldInsetRef.current) return
      toldInsetRef.current = inset
      webViewRef.current?.injectJavaScript(miniappKeyboardUpdateScript({inset, duration}))
    })
  }, [])
  useEffect(() => {
    if (!TELLS_KEYBOARD) return
    // "Will change frame" comes for every move, the keyboard going down included; "will hide" in case it doesn't.
    const changes = Keyboard.addListener("keyboardWillChangeFrame", (event) => {
      keyboardRef.current = event.endCoordinates
      tellKeyboard(event.duration)
    })
    const hides = Keyboard.addListener("keyboardWillHide", (event) => {
      keyboardRef.current = null
      tellKeyboard(event.duration)
    })
    return () => {
      changes.remove()
      hides.remove()
    }
  }, [tellKeyboard])
  // A new document starts with the keyboard down; one that starts with it up is told at once.
  useEffect(() => {
    toldInsetRef.current = 0
    if (TELLS_KEYBOARD && keyboardRef.current) tellKeyboard(0)
  }, [documentStarts, tellKeyboard])
  // The web view moved or changed size under the keyboard (the phone rotated): what it covers changed too.
  const handleFrameLayout = useCallback(() => {
    if (TELLS_KEYBOARD && keyboardRef.current) tellKeyboard(0)
  }, [tellKeyboard])

  const capabilities = useMemo(
    () =>
      drawsChrome || TELLS_KEYBOARD
        ? [
            ...MINIAPP_HOST_CAPABILITIES,
            ...(drawsChrome ? [MINIAPP_CHROME_CAPABILITY] : []),
            ...(TELLS_KEYBOARD ? [MINIAPP_KEYBOARD_CAPABILITY] : []),
          ]
        : undefined,
    [drawsChrome],
  )
  const injectedJS = useMemo(
    () =>
      [
        // First, so the host's script (such as kept localStorage) runs before anything else.
        beforeContentScript,
        buildMiniappGlobalsScript({
          // The miniapp sees its package name, whichever of its apps (`<pkg>@dev`) this screen is.
          packageName: packageNameOfApp(packageName),
          miniappLocal: true,
          miniappDeveloperMode: devBuild,
          capabilities,
          safeAreaInsets: {top, bottom, left, right},
          webviewFillsStatusBar: true,
          colorScheme,
          sideColumn,
          capsuleButtons: startingCapsuleButtons,
        }),
        buildMentraUiShim({packageName}),
        Platform.OS === "android" ? miniappHistoryBridge : "",
      ].join("\n"),
    // windowWidth: a page loaded after the window changed gets its capsule menu where it is now.
    [
      beforeContentScript,
      packageName,
      devBuild,
      capabilities,
      top,
      bottom,
      left,
      right,
      colorScheme,
      sideColumn,
      startingCapsuleButtons,
      windowWidth,
    ],
  )

  if (!screen || holdWebView) return null

  return (
    // The web view's frame, which the keyboard is measured against.
    <View ref={frameRef} collapsable={false} style={{flex: 1}} onLayout={handleFrameLayout}>
      <WebView
        // A new bundle root (an update) is a new document on the same URL.
        key={screen.uiRootDir}
        ref={handleRef}
        source={holdSource ? undefined : {uri: screen.uiUri}}
        // The bundle loads from its own origin, which serves only that bundle
        // and never has file access: the package's for a release, a
        // development origin for a development build.
        miniappOrigin={{
          packageName: screen.uiOriginName,
          rootDir: screen.uiRootDir,
          ...(screen.uiFilesDir ? {filesDir: screen.uiFilesDir} : {}),
        }}
        originWhitelist={miniappOriginWhitelist(screen.uiOrigin, getConfigValues().hostLinkPatterns)}
        onShouldStartLoadWithRequest={handleShouldStartLoad}
        javaScriptEnabled={true}
        domStorageEnabled={true}
        // Miniapps such as Livestreamer render muted autoplay previews using
        // either an inline WebRTC <video> or an HLS player iframe. WKWebView
        // blocks both unless the native host explicitly permits inline,
        // non-user-initiated media playback.
        allowsInlineMediaPlayback={true}
        mediaPlaybackRequiresUserAction={false}
        allowsFullscreenVideo={true}
        // iOS: no form bar (previous, next, done) above the keyboard. A miniapp is an app screen, not a web form:
        // the bar covered a chat's input as the keyboard came up, and the keyboard's return key and a tap outside
        // already finish typing. Android has no such bar.
        hideKeyboardAccessoryView={true}
        injectedJavaScriptBeforeContentLoaded={injectedJS}
        injectedJavaScript={Platform.OS === "android" ? miniappHistoryBridge : undefined}
        onMessage={handleMessage}
        onLoadStart={handleLoadStart}
        onLoadEnd={handleLoadEnd}
        onLoadProgress={handleLoadProgress}
        onContentProcessDidTerminate={handleTerminate}
        onError={handleError}
        onNavigationStateChange={handleNavStateChange}
        // ALWAYS true: WKWebView only arms its back-forward snapshot system when
        // this is true at mount time. A host's back gesture pops in-WebView
        // history first (through goBack) and only then closes the screen.
        allowsBackForwardNavigationGestures={true}
        bounces={false}
        overScrollMode="never"
        automaticallyAdjustContentInsets={false}
        contentInsetAdjustmentBehavior="never"
        scalesPageToFit={false}
        setBuiltInZoomControls={false}
        setDisplayZoomControls={false}
        // Android: forces requestDisallowInterceptTouchEvent(true) on every
        // touch so the RN parent ViewGroup can't steal multi-touch events
        // mid-pinch. Fixes pinch-zoom freeze on JS-driven maps (Google Maps)
        // where the second finger's touchend gets eaten and the recognizer
        // stays stuck in zoom mode. See flutter#182828,
        // react-native-webview#1649, manuelstofer/pinchzoom#115.
        nestedScrollEnabled={true}
        // A development build (one installed from a local address, such as the
        // URL `mentra-miniapp dev` prints) is inspectable from desktop Chrome
        // (chrome://inspect) or Safari in any app build, so its developer can see
        // the live page. On Android the switch is process-wide: once a
        // development build opens, the app's other web views are inspectable too
        // until it restarts, which needs adb (or a Mac the iPhone trusts) anyway.
        webviewDebuggingEnabled={__DEV__ || devBuild}
        // Until the page draws, the WebView is this colour, not Android's white.
        style={backgroundColor ? {flex: 1, backgroundColor} : {flex: 1}}
      />
    </View>
  )
})

/**
 * True iff `raw` is the shim's `{type:"ready"}` envelope, posted by
 * `mentra.ready()` (mentraUiShim.ts) once the miniapp UI has mounted and wired
 * up its `window.mentra` bridge.
 */
function isReadyEnvelope(raw: string): boolean {
  try {
    return (JSON.parse(raw) as {type?: string}).type === "ready"
  } catch {
    return false
  }
}

/**
 * A development build's page runs the dev server's DevTools agent (`mentra-miniapp dev` puts it in the build): it
 * posts `{type: "mentra_cdp_ready"}` once up and `{type: "mentra_cdp", message}` for each DevTools message, and takes
 * the dev server's through `window.__mentraDevtools.recv`. Any other build's page is never inspected. Returns true
 * when it handled one.
 */
function forwardDevtools(
  packageName: string,
  devBuild: boolean,
  webView: WebView | null,
  message: {type?: unknown; message?: unknown},
): boolean {
  if (message.type === "mentra_cdp_ready") {
    if (devBuild && webView) {
      devServerBridge.setInspectTarget(packageName, {
        send: (cdp) => {
          const literal = JSON.stringify(cdp)
          webView.injectJavaScript(`window.__mentraDevtools && window.__mentraDevtools.recv(${literal}); true;`)
        },
      })
    }
    return true
  }
  if (message.type === "mentra_cdp") {
    if (devBuild && typeof message.message === "string") devServerBridge.forwardCdp(packageName, message.message)
    return true
  }
  return false
}

/**
 * Intercept the WebView's console-tap `dev_log` envelope. The shim in
 * miniappGlobals.ts wraps `console.log/warn/error/info/debug` to post
 * `{payload:{type:"dev_log", level, args, ...}}`. MentraUIRouter drops
 * envelopes it doesn't know, so without this WebView console output would
 * reach neither the dev sidecar nor the React Native console.
 *
 * Forwards to the `mentra-miniapp dev` terminal (a no-op with no sidecar
 * connected) and to the React Native console, so installed-miniapp errors are
 * still inspectable with no laptop attached. Returns true when it handled one.
 */
function forwardWebViewDevLog(packageName: string, raw: string): boolean {
  let env: {payload?: {type?: string; level?: string; args?: unknown; timestamp?: number}}
  try {
    env = JSON.parse(raw)
  } catch {
    return false
  }
  const payload = env.payload
  if (!payload || payload.type !== "dev_log") return false
  const level = typeof payload.level === "string" ? payload.level : "log"
  const args = Array.isArray(payload.args) ? (payload.args as unknown[]) : []
  const timestamp = typeof payload.timestamp === "number" ? payload.timestamp : Date.now()
  devServerBridge.forwardLog(packageName, level, args, timestamp, "ui")
  const tag = `[MINIAPP ${packageName}]`
  const fn = (console as unknown as Record<string, (...a: unknown[]) => void>)[level] ?? console.log
  try {
    fn(tag, ...args)
  } catch {
    console.log(tag, ...args)
  }
  return true
}
