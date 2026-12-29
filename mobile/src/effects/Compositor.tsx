/**
 * Compositor — renders the foregrounded local miniapp over the rest of the app.
 *
 * Subscribes to the island apps store's `foregrounded` flag (set by
 * setForeground, e.g. from the AppSwitcher press path). At most one app is
 * foregrounded at a time. When an app becomes foreground the Compositor:
 *   1. Mounts <LocalMiniappView /> — which spawns the JSContext (idempotent)
 *      and renders the UI WebView — inside an Animated.View overlay.
 *   2. Plays the miniapp zoom (stores/miniappZoom.ts): a plain surface grows
 *      from the icon tapped to the whole screen, and the overlay shows over it
 *      once it has. Only then is the WebView created. Closing shrinks it back
 *      into the icon. Offline-hosted apps (Settings, glasses mirror) open and
 *      close the same way. Opened from the app switcher's card, the card's
 *      screenshot grows to the screen instead (SwitcherCardZoom), and the page
 *      replaces it once it has drawn.
 *   3. Registers the global capsule (house/X button) for the active miniapp.
 *   4. Owns the iOS-style left-edge swipe-to-back gesture; on commit it
 *      clears foreground. The overlay slides off and the WebView
 *      unmounts — the JSContext stays alive (backgrounded, not stopped).
 *
 * The always-on JSContext is owned by MentraJSRouter; the WebView is only
 * mounted while the miniapp is foreground.
 */

import {useCallback, useEffect, useRef, useState, type ComponentRef} from "react"
import {Keyboard, Platform, View, useWindowDimensions} from "react-native"
import {Gesture, GestureDetector} from "react-native-gesture-handler"
import Animated, {
  cancelAnimation,
  Easing,
  Extrapolation,
  interpolate,
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated"

import LocalMiniappView from "@/components/miniapp/LocalMiniappView"
import OfflineAppHost from "@/components/miniapp/OfflineAppHost"
import {isOfflineHosted} from "@/components/miniapp/offlineHostedPackages"
import {captureScreenshot, captureScreenshotForLater} from "@/effects/CapsuleMenu"
import {engine, useForegroundApp, SETTINGS, useSetting} from "@mentra/engine"
import {Screen} from "@/components/ignite/Screen"
import {OverAppContext} from "@/components/ignite/columnBack"
import {useSaferAreaInsets} from "@/contexts/SaferAreaContext"
import {useAppTheme} from "@/contexts/ThemeContext"
import {useMiniappZoomContentStyle} from "@/effects/MiniappZoom"
import {SwitcherCardZoom} from "@/effects/SwitcherCardZoom"
import {appSwitcherProgress, OPEN_SPRING, SWIPE_DISTANCE_THRESHOLD, SWIPE_PERCENT_THRESHOLD} from "@/stores/appSwitcher"
import {useNavigationStore} from "@/stores/navigation"
import {
  consumeMiniappOpening,
  openInPlaceUnlessChosen,
  peekMiniappOpening,
  useMiniappPresentationStore,
  type SwitcherCard,
} from "@/stores/miniappLaunch"
import {
  playMiniappZoomClose,
  playMiniappZoomOpen,
  prepareMiniappZoom,
  releaseMiniappZoom,
  settleMiniappZoom,
  takeMiniappZoomOrigin,
  timedFrom,
  visibleMiniappIcon,
} from "@/stores/miniappZoom"
import {hapticBuzz} from "@/utils/utils"
import CrustModule from "@mentra/crust"
const EDGE_HIT_WIDTH = 24
// Distance past which a slow drag commits the back gesture (fraction of screen
// width). UIKit's interactive pop commits at ~50%; we sit a hair under that.
const COMMIT_FRACTION = 0.5
// Rightward fling speed (px/s) that commits regardless of how far the drag got,
// matching the native "flick to go back" feel. Tuned to ignore slow drags.
const COMMIT_VELOCITY = 500
// Below this translation a fast flick is treated as an accidental swipe, not a
// deliberate back gesture — guards against twitchy taps near the edge.
const MIN_FLICK_TRANSLATION = 12
// Cap the velocity we hand to the commit spring so a frantic flick doesn't
// blow past the off-screen target and snap back visibly.
const MAX_COMMIT_VELOCITY = 3000
// Upward fling speed (px/s) that commits the bottom swipe-up to the app
// switcher regardless of how far the drag got.
const SWITCHER_COMMIT_VELOCITY = -500
// How far the overlay shrinks while the bottom swipe-up follows the finger.
const SWIPE_UP_SCALE_TO = 0.5
// Scale the overlay shrinks to when committing the bottom swipe-up to the app
// switcher (a deliberate zoom-out toward the switcher, distinct from the open/close zoom).
const FADE_OUT_SCALE_TO = 0.4
// A switcher card's screenshot growing to the screen: a smooth decelerate.
const CARD_ZOOM_DURATION_MS = 280
const CARD_ZOOM_EASING = Easing.bezier(0.2, 0, 0, 1)
// A miniapp opened from another one: the longest the opener's screen stays over it, should its page never say it drew.
const OUTGOING_MAX_MS = 5000
// How long the opener's screen stays once the new page says it has drawn: the page's first frame reaches the screen a
// few frames after its load ends and it calls mentra.ready(), and the cut should land on it, not on a blank page.
const OUTGOING_SETTLE_MS = 120

const noop = () => {}

type RenderedApp = NonNullable<ReturnType<typeof useForegroundApp>>

/** The miniapp a screen shows, kept in front until another one has drawn over it (see `outgoing`). */
interface Outgoing {
  app: RenderedApp
  key: string
  /** The page under it has said it drew: it goes after OUTGOING_SETTLE_MS. */
  released?: boolean
}

export default function Compositor() {
  const foregroundApp = useForegroundApp()
  const replacementGenerations = useMiniappPresentationStore((state) => state.replacementGenerations)
  const replacementGeneration = foregroundApp ? (replacementGenerations[foregroundApp.packageName] ?? 0) : 0
  const renderedGeneration = useRef(0)
  // A miniapp that comes to the front again mounts a new surface, also when the one it left is still shrinking away.
  // A miniapp restarted by its update can come back within that shrink, and the surface it left shows the files it
  // loaded before the update: with an unchanged version they are replaced in the same folder, so nothing else
  // would reload them.
  const leftForeground = useRef(false)
  const [openings, setOpenings] = useState(0)
  // Last foregrounded packageName (null = none) — lets the keyboard-dismiss
  // effect below fire only on real identity changes, not reference churn.
  const prevForegroundPackageRef = useRef<string | null>(null)
  const didSwipeToExit = useRef(false)
  const closingRequestRef = useRef<{
    packageName: string
    stop: boolean
    keepScreenshot?: boolean
    persistScreenshot?: () => Promise<void>
  } | null>(null)
  const [isClosing, setIsClosing] = useState(false)
  const viewShotRef = useRef<ComponentRef<typeof View>>(null)
  const insets = useSaferAreaInsets()
  const {theme} = useAppTheme()
  // The surface every miniapp opens and closes with: one plain light grey, like a browser's blank tab.
  const surfaceColorRef = useRef(theme.colors.primary_foreground)
  surfaceColorRef.current = theme.colors.primary_foreground
  const zoomStyle = useMiniappZoomContentStyle("compositor")

  // Keep the app mounted through the exit animation. `foregroundApp` flips to
  // null the instant clearForeground runs, but we hold `renderedApp` until the
  // fade-out completes so the overlay can animate off-screen before unmount.
  const [renderedApp, setRenderedApp] = useState(foregroundApp)
  const renderedAppRef = useRef(renderedApp)
  renderedAppRef.current = renderedApp
  const surfaceKey = (packageName: string) => `${packageName}:${replacementGenerations[packageName] ?? 0}:${openings}`
  const renderedKeyRef = useRef<string | null>(null)
  renderedKeyRef.current = renderedApp ? surfaceKey(renderedApp.packageName) : null
  // Opened from another miniapp, like a link: that one's screen stays, untouched, over the new one until the new page
  // has drawn, then goes with a hard cut. No Home, no zoom, no blank page in between.
  const [outgoing, setOutgoing] = useState<Outgoing | null>(null)
  const outgoingRef = useRef(outgoing)
  outgoingRef.current = outgoing
  useEffect(() => {
    if (!outgoing) return
    const timer = setTimeout(() => setOutgoing(null), outgoing.released ? OUTGOING_SETTLE_MS : OUTGOING_MAX_MS)
    return () => clearTimeout(timer)
  }, [outgoing])
  // The capsule (house/X button) is hidden during the open animation and only
  // revealed once the fade-in/zoom-in completes, so it doesn't pop in while the
  // overlay is still growing into place.
  const [capsuleVisible, setCapsuleVisible] = useState(false)
  const [iosAppSwitcherBottomSwipe, setIosAppSwitcherBottomSwipe] = useSetting(
    SETTINGS.ios_app_switcher_bottom_swipe.key,
  )
  useEffect(() => {
    // A TextInput focused in one miniapp/screen can otherwise keep the IME's
    // served view across a switch to a different app (or back to none on
    // minimize), causing the keyboard to pop back up over a screen with no
    // visible input field. This is the single choke point both directions
    // funnel through. Gate on the foregrounded IDENTITY, not the object:
    // refresh() hands this effect a new foregroundApp reference on every
    // store poll even while the same miniapp stays foregrounded, and
    // dismissing on those would drop the keyboard mid-typing (e.g. an RN
    // TextInput on a settings screen) with no actual app switch.
    const currentPackage = foregroundApp?.packageName ?? null
    const previousPackage = prevForegroundPackageRef.current
    if (currentPackage !== previousPackage) {
      prevForegroundPackageRef.current = currentPackage
      Keyboard.dismiss()
      // The person left a miniapp that hadn't started yet: its start still waited for its update check, behind the
      // splash. Leaving the splash cancels the open, so the miniapp doesn't start later behind their back. The
      // check, and any update it found, carry on.
      if (previousPackage && engine.miniapps.startWait(previousPackage)) {
        void engine.miniapps
          .stop(previousPackage)
          .catch((error) => console.warn(`Compositor: failed to cancel the start of ${previousPackage}`, error))
      }
    }
    if (foregroundApp) {
      const reopened = leftForeground.current
      leftForeground.current = false
      if (reopened) setOpenings((count) => count + 1)
      // Mount before starting the zoom, and keep the same reference across store refreshes.
      const replaced = reopened || renderedGeneration.current !== replacementGeneration
      renderedGeneration.current = replacementGeneration
      // A new screen opening with the zoom is hidden from the frame it mounts, before the zoom starts.
      const opening = replaced || currentPackage !== previousPackage
      // Taking the front straight from another miniapp: in place, like following a link.
      const fromMiniapp = !reopened && previousPackage !== null && currentPackage !== previousPackage
      if (fromMiniapp) openInPlaceUnlessChosen(foregroundApp.packageName)
      const next = opening ? peekMiniappOpening(foregroundApp.packageName) : null
      const leaving = renderedAppRef.current
      const leavingKey = renderedKeyRef.current
      if (outgoingRef.current?.app.packageName === currentPackage) {
        // Back to the screen still showing before the one it opened had drawn: that screen simply stays.
        setOutgoing(null)
      } else if (
        fromMiniapp &&
        next?.animation === "none" &&
        leaving &&
        leavingKey &&
        leaving.packageName !== currentPackage &&
        !isOfflineHosted(leaving.packageName) &&
        !closingRequestRef.current
      ) {
        // The screen on top stays there: the opener's, or the one before it if that one still covers it.
        setOutgoing((current) => current ?? {app: leaving, key: leavingKey})
      }
      if (next?.animation === "zoom") prepareMiniappZoom("compositor")
      if (next?.card) {
        // From a switcher card: the screen is hidden, and the card's screenshot is over it, from the frame it mounts.
        fadeOpacity.value = 0
        cardProgress.value = 0
        cardState.current = {zoomed: false, shown: false}
        setCardZoom({packageName: foregroundApp.packageName, card: next.card})
      }
      setRenderedApp((prev) => (prev?.packageName === foregroundApp.packageName && !replaced ? prev : foregroundApp))
    } else {
      leftForeground.current = true
      setOutgoing(null)
    }
    if (Platform.OS === "ios" && iosAppSwitcherBottomSwipe) {
      if (foregroundApp) {
        CrustModule.setDeferredSystemGestures(["bottom"]).catch((e) =>
          console.warn("MANTLE: setDeferredSystemGestures failed", e),
        )
      } else {
        CrustModule.setDeferredSystemGestures([]).catch((e) =>
          console.warn("MANTLE: setDeferredSystemGestures failed", e),
        )
      }
    }
  }, [foregroundApp, replacementGeneration])

  const isForeground = foregroundApp != null
  // LocalMiniappView toggles this off while the foregrounded miniapp's WebView
  // has in-app history (so the WebView's own back-swipe handles it) and back on
  // once the WebView is at page 0 (so our edge swipe backgrounds the miniapp).
  const gestureEnabled = useNavigationStore((s) => s.forceGestureEnabled)
  const {width: screenWidth, height: screenHeight} = useWindowDimensions()
  const commitThreshold = screenWidth * COMMIT_FRACTION

  const handleShouldCapture = useCallback(() => {
    console.log("handleShouldCapture()")
    captureScreenshot(viewShotRef, foregroundApp?.packageName ?? "", insets.top)
  }, [foregroundApp?.packageName, insets.top])

  // Exit for the swipe-commit paths: the screenshot was already captured at
  // commit time (while the overlay was still mounted — the CLOSE effect
  // unmounts swipe exits immediately, so capturing here would race teardown).
  const finishSwipeExit = useCallback(() => {
    engine.miniapps.clearForeground()
  }, [])

  const swipeTranslateX = useSharedValue(0)
  const swipeTranslateY = useSharedValue(0)
  const fadeOpacity = useSharedValue(0)
  const fadeScale = useSharedValue(1)
  // Opened from the app switcher: its card's screenshot, over the screen until the page has drawn. `zoomed`: it fills
  // the screen; `shown`: the page has drawn (or says why not). It goes once both are true.
  const [cardZoom, setCardZoom] = useState<{packageName: string; card: SwitcherCard} | null>(null)
  const cardProgress = useSharedValue(0)
  const cardState = useRef({zoomed: false, shown: false})
  const animatedStyle = useAnimatedStyle(() => ({
    opacity: fadeOpacity.value,
    transform: [{translateX: swipeTranslateX.value}, {translateY: swipeTranslateY.value}, {scale: fadeScale.value}],
  }))

  // Leaving while the switcher card's screenshot is still up: it goes, and the page under it is what leaves.
  const dropCardZoom = useCallback(() => {
    cancelAnimation(cardProgress)
    if (!cardState.current.zoomed) fadeOpacity.value = 1
    cardState.current = {zoomed: false, shown: false}
    setCardZoom(null)
  }, [cardProgress, fadeOpacity])

  const finishClose = useCallback((packageName: string) => {
    const request = closingRequestRef.current
    if (request?.packageName !== packageName) return
    closingRequestRef.current = null
    setIsClosing(false)
    setRenderedApp((current) => (current?.packageName === packageName ? null : current))
    // The surface stays in the icon's place until the overlay has gone.
    settleMiniappZoom("compositor")
    if (engine.miniapps.list().some((app) => app.packageName === packageName && app.foregrounded)) {
      // The surface is already offscreen; skip the foreground effect's second slide.
      didSwipeToExit.current = true
      engine.miniapps.clearForeground()
    }
    if (request.stop) {
      void engine.miniapps.stop(packageName).catch((error) => {
        console.warn(`Compositor: failed to stop ${packageName}`, error)
      })
      // stop() clears running synchronously. The animation-only marker must
      // end here so a relaunch remains visible while runtime teardown settles.
      const presentation = useMiniappPresentationStore.getState()
      if (presentation.closingPackageName === packageName) presentation.setClosingPackageName(null)
    } else {
      void request.persistScreenshot?.()
    }
  }, [])

  const handleClose = useCallback(() => {
    const packageName = renderedApp?.packageName
    if (!packageName || closingRequestRef.current) return
    closingRequestRef.current = {packageName, stop: true}
    setOutgoing(null)
    dropCardZoom()
    // Remove both tray representations before the exit animation reveals Home.
    // Keep the runtime alive until the surface has finished shrinking away.
    useMiniappPresentationStore.getState().setClosingPackageName(packageName)
    setIsClosing(true)
  }, [renderedApp?.packageName, dropCardZoom])

  const handleMinimize = useCallback(() => {
    const packageName = renderedApp?.packageName
    if (!packageName || closingRequestRef.current) return
    // Left before its page drew over the switcher card's screenshot: the card keeps that screenshot.
    closingRequestRef.current = {packageName, stop: false, keepScreenshot: cardZoom !== null}
    setOutgoing(null)
    dropCardZoom()
    setIsClosing(true)
  }, [renderedApp?.packageName, dropCardZoom, cardZoom])

  const handleBack = useCallback(
    (capturePreview = true) => {
      if (Platform.OS === "android" && capturePreview) {
        handleMinimize()
        return
      }
      if (capturePreview) void captureScreenshot(viewShotRef, foregroundApp?.packageName ?? "", insets.top)
      engine.miniapps.clearForeground()
    },
    [foregroundApp?.packageName, handleMinimize, insets.top],
  )

  useEffect(() => {
    const request = closingRequestRef.current
    if (!isClosing || !request) return
    const {packageName} = request

    // BEFORE: commit disabled touches, release the pressed state, and let native
    // views draw it. Start from this effect so those changes precede the zoom.
    let cancelled = false
    let frame: number | undefined
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(async () => {
        if (cancelled || closingRequestRef.current !== request) return
        if (!request.stop && !request.keepScreenshot) {
          // Only the native pixel capture must happen before movement. Image
          // processing, disk persistence, and the switcher update wait until after.
          const persist = await captureScreenshotForLater(viewShotRef, packageName, insets.top)
          if (cancelled || closingRequestRef.current !== request) return
          request.persistScreenshot = persist
        }
        // DURING: only animate the surface, back into its icon when Home shows it. Keep foreground and runtime
        // intact. AFTER: update Home and either stop the runtime or persist its preview.
        playMiniappZoomClose(
          "compositor",
          visibleMiniappIcon(packageName, {width: screenWidth, height: screenHeight}),
          surfaceColorRef.current,
          () => finishClose(packageName),
        )
      })
    })
    return () => {
      cancelled = true
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [isClosing, screenWidth, screenHeight, finishClose, insets.top])

  const markSwipedToExit = () => {
    didSwipeToExit.current = true
    // Swipe exits bypass OfflineAppHost's beginExit(), so the host never gets
    // to stand its NavInterceptor down itself. Clear it here so pushes landing
    // during the exit spring reach the real router instead of the dying host's
    // internal stack. (Identity-guarded cleanups make this safe: the host's
    // unmount cleanup only clears an interceptor that is still its own.)
    useNavigationStore.getState().setInterceptor(null)
  }

  const swipeGesture = Gesture.Pan()
    .activeOffsetX(10)
    .failOffsetY([-15, 15])
    .onUpdate((e) => {
      if (Platform.OS !== "ios") return
      // Track the finger, clamped to [0, screenWidth] so the release spring
      // starts from a sane position.
      swipeTranslateX.value = Math.min(screenWidth, Math.max(0, e.translationX))
    })
    .onEnd((e) => {
      // Commit when the drag passed the distance threshold OR was released as a
      // fast rightward flick (past a small minimum travel) — same dual
      // criterion UIKit's interactive pop uses.
      let committed =
        e.translationX > commitThreshold || (e.velocityX > COMMIT_VELOCITY && e.translationX > MIN_FLICK_TRANSLATION)

      if (e.velocityX < -100) {
        committed = false
      }

      if (Platform.OS !== "ios") {
        if (committed) runOnJS(handleBack)()
        return
      }

      if (committed) {
        // Continue off-screen carrying the release velocity so finger → spring
        // is seamless. Clamp the seed so a violent flick doesn't overshoot.
        const velocity = Math.min(Math.max(e.velocityX, 0), MAX_COMMIT_VELOCITY)
        runOnJS(markSwipedToExit)()
        // Capture the app-switcher card now, while the overlay is guaranteed
        // mounted for the whole spring (the swipe exit unmounts right after
        // clearForeground, unlike the button close's slide-out grace period).
        runOnJS(handleShouldCapture)()
        swipeTranslateX.value = withSpring(
          screenWidth,
          {damping: 50, stiffness: 800, velocity, overshootClamping: true},
          (finished) => {
            if (finished) runOnJS(finishSwipeExit)()
          },
        )

        // swipeTranslateX.value = withTiming(screenWidth*1.1, {duration: 100}, (finished) => {
        //   if (finished) runOnJS(handleBack)()
        // })
      } else {
        // Snap back to rest, also respecting the release velocity (which may be
        // negative — leftward — when the user reverses to cancel).
        swipeTranslateX.value = withSpring(0, {
          // ...SWIPE_SPRING,
          velocity: e.velocityX,
          damping: 50,
          stiffness: 800,
          overshootClamping: true,
        })
      }
    })

  // Bottom swipe-up → app switcher (iOS home-indicator style). Commits by
  // backgrounding the miniapp and leaving the AppSwitcher open on /home.
  const commitToSwitcher = useCallback(() => {
    // The switcher lives on the home route — make sure it's underneath us. Home already there stays as it is.
    useNavigationStore.getState().clearHistoryAndGoHome()
    // Not handleBack(): the overlay is already shrunk/faded, so capturing here
    // would overwrite the fresh screenshot taken at gesture begin.
    engine.miniapps.clearForeground()
  }, [])

  const hasBuzzed = useSharedValue(false)
  const swipeUpGesture = Gesture.Pan()
    .activeOffsetY(-10)
    .failOffsetY(15)
    .onBegin(() => {
      // Fresh screenshot before any transform so the switcher card is current.
      runOnJS(handleShouldCapture)()
    })
    .onUpdate((e) => {
      let ty = Math.min(0, e.translationY)
      ty = Math.max(ty, -screenHeight / 4)
      // swipeTranslateY.value = interpolate(ty, [0, screenHeight * 0.5], [0, ty*0.8], Extrapolation.CLAMP)
      let translateY = ty - (fadeScale.value * screenHeight) / 2 + screenHeight / 2
      // console.log("translateY", translateY, -screenHeight/4)
      swipeTranslateY.value = Math.max(-screenHeight / 2, translateY)
      // Shrink toward the center following the finger.
      fadeScale.value = interpolate(-ty, [0, screenHeight * 0.3], [1, 0.5], Extrapolation.CLAMP)
      // Reveal the switcher behind us, capped below 1 until release so the open
      // snap only fires on commit.
      // appSwitcherProgress.value = Math.min(0.9, -ty / SWIPE_DISTANCE_THRESHOLD)

      // Reveal the switcher behind us, capped below 1 until release so the open
      // snap only fires on commit.
      // appSwitcherProgress.value = Math.min(0.9, -ty / SWIPE_DISTANCE_THRESHOLD)

      let val = Math.min(0.9, -ty / SWIPE_DISTANCE_THRESHOLD)
      const shouldOpen = val > SWIPE_PERCENT_THRESHOLD || -ty > SWIPE_DISTANCE_THRESHOLD
      if (shouldOpen && !hasBuzzed.value) {
        hasBuzzed.value = true
        runOnJS(hapticBuzz)()
      }
    })
    .onEnd((e) => {
      hasBuzzed.value = false
      const distance = -e.translationY
      let val = Math.min(0.9, distance / SWIPE_DISTANCE_THRESHOLD)
      const committed =
        val > SWIPE_PERCENT_THRESHOLD ||
        distance > SWIPE_DISTANCE_THRESHOLD ||
        (e.velocityY < SWITCHER_COMMIT_VELOCITY && distance > MIN_FLICK_TRANSLATION)

      if (committed) {
        runOnJS(markSwipedToExit)()
        appSwitcherProgress.value = withSpring(1, OPEN_SPRING)
        // Keep drifting up and shrinking while the fade-out plays.
        // swipeTranslateY.value = withSpring(e.translationY - 60, {damping: 50, stiffness: 800})
        fadeScale.value = withSpring(FADE_OUT_SCALE_TO, {damping: 50, stiffness: 800})
        fadeOpacity.value = withTiming(0, {duration: 200}, (finished) => {
          if (finished) runOnJS(commitToSwitcher)()
        })
      } else {
        swipeTranslateY.value = withSpring(0, {
          velocity: e.velocityY,
          damping: 50,
          stiffness: 800,
          overshootClamping: true,
        })
        fadeScale.value = withSpring(1, {damping: 50, stiffness: 800, overshootClamping: true})
        // appSwitcherProgress.value = withSpring(0, {damping: 20, stiffness: 500, overshootClamping: true})
      }
    })

  useEffect(() => {
    useMiniappPresentationStore.getState().setRevealedPackageName(null)
  }, [foregroundApp?.packageName])

  // The page has drawn (or says why it hasn't): it replaces the switcher card's screenshot, with a hard cut, once that
  // fills the screen.
  const handlePageShown = useCallback(() => {
    setOutgoing((current) => (current && !current.released ? {...current, released: true} : current))
    cardState.current.shown = true
    if (cardState.current.zoomed) setCardZoom(null)
  }, [])

  const finishOpening = useCallback(
    (packageName: string) => {
      // The overlay is on screen from the zoom's last frame (useMiniappZoomContentStyle). Its WebView is created a frame
      // later, once nothing moves, so creating it never holds a frame of the motion.
      requestAnimationFrame(() => {
        setCapsuleVisible(true)
        // Native hosted screens have no WebView splash; their entrance is the reveal.
        if (isOfflineHosted(packageName)) {
          useMiniappPresentationStore.getState().setRevealedPackageName(packageName)
          handlePageShown()
        }
        settleMiniappZoom("compositor")
      })
    },
    [handlePageShown],
  )

  const finishCardZoom = useCallback(
    (packageName: string) => {
      cardState.current.zoomed = true
      if (cardState.current.shown) setCardZoom(null)
      finishOpening(packageName)
    },
    [finishOpening],
  )

  // The switcher card's screenshot has been drawn at the card: grow it to the screen. The page under it shows from the
  // frame it gets there, under the screenshot, and its WebView is created then (finishOpening).
  const startCardZoom = useCallback(
    (packageName: string) => {
      cardProgress.value = timedFrom(
        0,
        1,
        {duration: CARD_ZOOM_DURATION_MS, easing: CARD_ZOOM_EASING, reduceMotion: ReduceMotion.System},
        (finished) => {
          "worklet"
          if (!finished) return
          fadeOpacity.value = 1
          runOnJS(finishCardZoom)(packageName)
        },
      )
    },
    [cardProgress, fadeOpacity, finishCardZoom],
  )

  // Start after the overlay mounts, so it is there to show the moment the zoom fills the screen.
  // Key on renderedApp rather than foregroundApp, which changes before the overlay exists.
  const openedPackageRef = useRef<string | null>(null)
  useEffect(() => {
    if (!renderedApp || !isForeground) return
    const packageName = renderedApp.packageName
    // Only play the open zoom when a NEW app is foregrounded, not on unrelated
    // re-renders (e.g. capsule/gesture state changes) while it's already open.
    if (openedPackageRef.current === renderedApp.packageName) return
    openedPackageRef.current = renderedApp.packageName

    // A different app can be foregrounded externally during the close animation.
    const closingPackage = closingRequestRef.current?.packageName
    if (closingPackage && closingPackage !== renderedApp.packageName) finishClose(closingPackage)
    didSwipeToExit.current = false // reset so we can animate out again
    setCapsuleVisible(false) // the WebView waits until the zoom has finished
    fadeScale.value = 1
    swipeTranslateY.value = 0
    swipeTranslateX.value = 0
    const {animation, card} = consumeMiniappOpening(renderedApp.packageName)
    // Under a switcher card's screenshot, the screen stays hidden until that fills the screen.
    fadeOpacity.value = card ? 0 : 1
    // A switcher card's screenshot went up with the screen (the foreground effect above); any other open has none.
    if (!card) setCardZoom(null)
    // Opened in place, over a screen already there (MiniappOpenWait's, or a link's): it takes that one's place.
    if (animation === "none") {
      releaseMiniappZoom("compositor")
      finishOpening(packageName)
      return
    }
    if (animation === "expand") {
      // From the app switcher's card: its screenshot grows to the screen (SwitcherCardZoom, which starts it once drawn).
      // The page stays hidden under it until then.
      releaseMiniappZoom("compositor")
      fadeOpacity.value = 0
      return
    }

    // Every other open: the zoom from the icon tapped (or, with none, from the middle of the screen).
    playMiniappZoomOpen("compositor", takeMiniappZoomOrigin(packageName), surfaceColorRef.current, () =>
      finishOpening(packageName),
    )
    // Depend on the package STRING, not the renderedApp object. refresh() is
    // event-driven and re-creates app objects on every poll, so depending on the
    // object re-ran this effect (and re-rendered the overlay) mid-slide — the
    // source of the open-animation hitch. The package only changes when a truly
    // different app is foregrounded, which is the only time we want to re-open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    renderedApp?.packageName,
    isForeground,
    swipeTranslateX,
    swipeTranslateY,
    fadeOpacity,
    fadeScale,
    screenWidth,
    finishClose,
    finishOpening,
  ])

  // Foreground-driven dismissal. X, minimize and swipe exits drive their own
  // animations and must not start a second one here.
  useEffect(() => {
    if (isForeground) return
    openedPackageRef.current = null // allow the next open to zoom again
    dropCardZoom()
    if (closingRequestRef.current) return
    if (didSwipeToExit.current) {
      // The swipe gesture already drove the overlay off-screen (edge swipe) or
      // faded it out (switcher swipe-up) before clearing foreground — unmount
      // immediately. Skipping the unmount here left renderedApp set forever:
      // the host stayed mounted invisibly, and for offline-hosted apps its
      // still-registered NavInterceptor silently swallowed every later push()
      // to a route it owns (e.g. home's glasses card → /miniapps/settings/main
      // after swiping out of Settings).
      setRenderedApp(null)
      return
    }
    const packageName = renderedApp?.packageName
    if (!packageName) return
    // Unmount (tear down the WebView) only after it has shrunk away.
    playMiniappZoomClose(
      "compositor",
      visibleMiniappIcon(packageName, {width: screenWidth, height: screenHeight}),
      surfaceColorRef.current,
      () => {
        setRenderedApp((current) => (current?.packageName === packageName ? null : current))
        settleMiniappZoom("compositor")
      },
    )
    // Only when it leaves the front: renderedApp changes as it goes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isForeground])

  if (!renderedApp) return null

  return (
    <Animated.View
      pointerEvents={isClosing ? "none" : isForeground ? "auto" : "box-none"}
      // Closing, the page shrinks and fades as one GPU texture: drawn through a layer instead, a WebView costs the
      // close whole frames.
      renderToHardwareTextureAndroid={isClosing || !isForeground}
      // Opening, a host screen (Settings, Gallery) is drawn all but invisibly under the zoom. Without an offscreen
      // layer Android gives that opacity to each view on its own, and the shadow a view casts (`elevation`: Gallery's
      // Sync card, a switch's thumb) is drawn at full strength: its outline showed on the zoom before the page did.
      // Through the layer the page, shadows and all, is one picture faded as one. At opacity 1 no layer is made.
      needsOffscreenAlphaCompositing={isOfflineHosted(renderedApp.packageName)}
      style={[{position: "absolute", top: 0, bottom: 0, left: 0, right: 0, zIndex: 10}, zoomStyle]}>
      <Animated.View pointerEvents="box-none" style={[{flex: 1}, animatedStyle]}>
        {/* <View ref={viewShotRef} className="h-30 w-30 absolute inset-0"> */}
        {/* Over the app's own screens: the side column's Back is this miniapp's, or its hosted screens'. */}
        <OverAppContext.Provider value={true}>
          <Screen
            preset="fixed"
            backgroundColor="transparent"
            // A miniapp fills the screen to its sides and gets the side insets, as it does the top one.
            sideInsets={false}
            // A miniapp lays out its own width: a hosted app screen keeps to a readable column itself.
            readableWidth={false}
            // safeAreaEdges={Platform.OS === "android" ? ["top", "bottom"] : ["top"]}
            KeyboardAvoidingViewProps={{enabled: false}}
            className="px-0"
            ref={viewShotRef}>
            {/* Each screen in its own keyed layer, so the opener's screen keeps its WebView while it stays over the one it
              opened (`outgoing`), drawn after it and so on top, until that one has drawn. The layer is a real view from
              its first frame (collapsable={false}): becoming the outgoing layer (pointerEvents="none") would otherwise
              create one then and move the WebView into it, and on Android a moved WebView drops its picture for a
              frame. It also keeps each screen's capsule above its own screen only, not above the opener's. */}
            <View key={surfaceKey(renderedApp.packageName)} collapsable={false} className="absolute inset-0">
              {isOfflineHosted(renderedApp.packageName) ? (
                <OfflineAppHost
                  // Keyed (by the layer around it) by package for the same reason as LocalMiniappView below:
                  // switching between two offline-hosted apps must mount a fresh host
                  // (the internal stack only seeds from def.initialRoute on mount, so
                  // a reused instance would keep the previous app's stack).
                  packageName={renderedApp.packageName}
                  appName={renderedApp.name}
                  iconUrl={renderedApp.logoUrl}
                  onExit={handleBack}
                  onClose={handleClose}
                  onMinimize={handleMinimize}
                  onShouldCapture={handleShouldCapture}
                  // In its final place from the frame the screen shows over the zoom, as on a web miniapp's screen. iOS
                  // waits a frame more: its glass capsule misdraws when configured under a hidden or moving ancestor.
                  showCapsule={Platform.OS === "android" || capsuleVisible}
                />
              ) : (
                <LocalMiniappView
                  // Keyed (by the layer around it) by package so switching from app A to app B mounts a FRESH
                  // WebView instead of navigating the existing one to B's URL. Reusing
                  // the instance left A's page in WKWebView's back-history, so
                  // `webViewCanGoBack` became true under B — which disabled the
                  // Compositor's minimize-swipe and made the back-swipe pop to A's
                  // page instead of returning home.
                  openingComplete={capsuleVisible}
                  onPageShown={handlePageShown}
                  packageName={renderedApp.packageName}
                  appName={renderedApp.name}
                  version={renderedApp.version}
                  devBuild={renderedApp.isMiniappDev === true}
                  iconUrl={renderedApp.logoUrl}
                  onExit={handleBack}
                  onClose={handleClose}
                  onMinimize={handleMinimize}
                  onShouldCapture={handleShouldCapture}
                  // The capsule is on the screen from the frame it shows over the zoom. iOS waits a frame more for it: its
                  // glass capsule misdraws when configured under a hidden or moving ancestor.
                  showCapsule={Platform.OS === "android" || capsuleVisible}
                />
              )}
            </View>
            {outgoing && outgoing.app.packageName !== renderedApp.packageName && (
              // The opener's screen as it was, untouchable, until the screen under it has drawn.
              <View key={outgoing.key} collapsable={false} className="absolute inset-0" pointerEvents="none">
                <LocalMiniappView
                  openingComplete
                  packageName={outgoing.app.packageName}
                  appName={outgoing.app.name}
                  version={outgoing.app.version}
                  devBuild={outgoing.app.isMiniappDev === true}
                  iconUrl={outgoing.app.logoUrl}
                  onExit={noop}
                  onClose={noop}
                  onMinimize={noop}
                  onShouldCapture={noop}
                  showCapsule
                />
              </View>
            )}
          </Screen>
        </OverAppContext.Provider>
        {/* </View> */}
        {isForeground && gestureEnabled && Platform.OS === "ios" && (
          <GestureDetector gesture={swipeGesture}>
            <View
              style={{
                position: "absolute",
                top: 0,
                bottom: 0,
                left: 0,
                width: EDGE_HIT_WIDTH,
                zIndex: 10,
              }}
            />
          </GestureDetector>
        )}
        {/* Bottom swipe-up to the app switcher — always available while
          foregrounded (unlike the edge swipe, it doesn't defer to webview
          history via forceGestureEnabled). */}
        {isForeground && Platform.OS === "ios" && iosAppSwitcherBottomSwipe && (
          <GestureDetector gesture={swipeUpGesture}>
            <View
              style={{
                position: "absolute",
                bottom: 0,
                left: 0,
                right: 0,
                height: Math.max(insets.bottom, 24),
                zIndex: 11,
              }}
            />
          </GestureDetector>
        )}
        {/* {isForeground && <CapsuleMenu forceShow={true} />} */}
      </Animated.View>
      {cardZoom?.packageName === renderedApp.packageName && (
        <SwitcherCardZoom
          card={cardZoom.card}
          progress={cardProgress}
          onReady={() => startCardZoom(cardZoom.packageName)}
          onClose={handleClose}
          onMinimize={handleMinimize}
        />
      )}
    </Animated.View>
  )
}
