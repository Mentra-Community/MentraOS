/**
 * PageLoadBar — a browser's progress line: a thin, flat line along the top edge of a miniapp's page that grows from
 * left to right as the miniapp loads. One solid neutral colour: the theme's border grey on a light screen, white on a
 * dark one. No labels, no spinner, no fade.
 *
 * It only reaches the end when the miniapp itself says it is up: the page's load (the WebView's own progress) fills
 * the first 90%, easing forward on its own while the page waits so it never looks frozen. Once the page has loaded it
 * holds still at 90% while the miniapp's code boots, until the miniapp reports ready (`mentra.ready()`, its `ready`
 * handshake): then it is gone, the same frame. If no ready ever comes, it gives up READY_FALLBACK_MS after the page
 * loaded and goes too.
 *
 * A line that replaces another one (the screen of a link being opened handing over to the miniapp's own screen) starts
 * where the other one was, so the person sees one line.
 */
import {useEffect, useState} from "react"
import {View} from "react-native"
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated"

import {useSaferAreaInsets} from "@/contexts/SaferAreaContext"
import {useAppTheme} from "@/contexts/ThemeContext"

/** Switch off to hide every page load line in the app. */
export const PAGE_LOAD_BAR_ENABLED = true

export const PAGE_LOAD_BAR_HEIGHT = 2
/** How far the page's own load takes the line; the rest is the miniapp booting until it says ready. */
export const PAGE_LOADED_AT = 0.9
/** With the page loaded and no ready from the miniapp after this long, the line goes anyway. */
export const READY_FALLBACK_MS = 5000
/** Where the line starts as soon as a page starts loading, like a browser's. */
const FIRST_STEP = 0.08
/** How far the line eases on its own while the page loads: short of where the loaded page puts it. */
const CREEP_CEILING = 0.85
/** A line that ended this recently hands its place to the next one. */
const HANDOFF_MS = 1500

let lastShown = {value: 0, at: 0}

export type PageLoadBarEnd = "ready" | "fallback"

interface PageLoadBarProps {
  /** How far the page has loaded, 0 to 1, as its WebView reports it. */
  progress: number
  /** The page's document has loaded: the line holds at 90% from here. */
  pageLoaded?: boolean
  /** The miniapp reported ready: the line is gone at once. */
  ready: boolean
  /** The line has gone: on the miniapp's ready, or the fallback when none came. */
  onFinished?: (end: PageLoadBarEnd) => void
}

/** The line's colour: the theme's border grey on a light screen, white on a dark one. */
export function pageLoadBarColor(theme: {isDark: boolean; colors: {border: string}}): string {
  return theme.isDark ? "#FFFFFF" : theme.colors.border
}

/** Where the line stands for a page loaded this far: the page's load fills the first 90%. */
export function pageLoadBarTarget(progress: number, pageLoaded: boolean): number {
  if (pageLoaded) return PAGE_LOADED_AT
  return Math.min(PAGE_LOADED_AT, Math.max(FIRST_STEP, progress * PAGE_LOADED_AT))
}

export default function PageLoadBar({progress, pageLoaded = false, ready, onFinished}: PageLoadBarProps) {
  const {theme} = useAppTheme()
  const insets = useSaferAreaInsets()
  const color = pageLoadBarColor(theme)
  const [start] = useState(() => (Date.now() - lastShown.at < HANDOFF_MS ? lastShown.value : 0))
  const width = useSharedValue(start)
  const [timedOut, setTimedOut] = useState(false)
  const gone = ready || timedOut

  // The page has loaded but the miniapp never says ready: don't hold the line up forever.
  useEffect(() => {
    if (!pageLoaded || ready) return
    const timer = setTimeout(() => setTimedOut(true), READY_FALLBACK_MS)
    return () => clearTimeout(timer)
  }, [pageLoaded, ready])

  useEffect(() => {
    if (gone) {
      cancelAnimation(width)
      lastShown = {value: width.value, at: Date.now()}
      onFinished?.(ready ? "ready" : "fallback")
      return
    }
    const target = Math.max(pageLoadBarTarget(progress, pageLoaded), Math.min(width.value, PAGE_LOADED_AT))
    if (pageLoaded) {
      // Loaded: the line goes to 90% and stays there, still, until the miniapp says ready.
      width.value = withTiming(target, {duration: 200, easing: Easing.out(Easing.quad)})
      return
    }
    const creep = target < CREEP_CEILING ? target + (CREEP_CEILING - target) * 0.6 : target
    width.value = withSequence(
      withTiming(target, {duration: 250, easing: Easing.out(Easing.quad)}),
      withTiming(creep, {duration: 8000, easing: Easing.out(Easing.cubic)}),
    )
    // The callback is read once, at the end: a new one each render needn't restart anything.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress, pageLoaded, gone])

  useEffect(
    () => () => {
      lastShown = {value: width.value, at: Date.now()}
    },
    [width],
  )

  const style = useAnimatedStyle(() => ({width: `${width.value * 100}%`}))
  if (!PAGE_LOAD_BAR_ENABLED || gone) return null
  return (
    <View
      pointerEvents="none"
      testID="page-load-bar"
      style={{position: "absolute", top: insets.top, left: 0, right: 0, height: PAGE_LOAD_BAR_HEIGHT, zIndex: 20}}>
      <Animated.View
        testID="page-load-bar-fill"
        style={[{height: PAGE_LOAD_BAR_HEIGHT, backgroundColor: color}, style]}
      />
    </View>
  )
}
