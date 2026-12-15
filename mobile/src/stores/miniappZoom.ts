/**
 * The one motion a miniapp screen comes and goes with, the way a phone's launcher opens an app: a plain light grey
 * surface (the same for every miniapp, like a browser's blank tab) grows out of the icon that was tapped to fill the
 * screen, with the capsule on its top-right corner growing with it to its place, and the screen shows on top of it once it has. Closing plays it backwards, into the icon when it is on screen. Every way of opening a miniapp (Home, All Apps,
 * search, a link, a miniapp still installing) plays this same motion; only the rectangle it starts from differs.
 *
 * The motion runs on the UI thread (effects/MiniappZoom.tsx draws it). Who opens a screen measures the icon tapped
 * (`miniappIconRect`) and leaves it here (`setMiniappZoomOrigin`); the screen that opens (`owner`) plays the zoom and
 * hides behind it until it ends (`useMiniappZoomContentStyle`).
 */
import type {ComponentRef} from "react"
import type {View} from "react-native"
import {
  Easing,
  ReduceMotion,
  cancelAnimation,
  makeMutable,
  withSequence,
  withTiming,
  type SharedValue,
} from "react-native-reanimated"
import {scheduleOnRN, scheduleOnUI} from "react-native-worklets"
import {create} from "zustand"

export interface ZoomRect {
  x: number
  y: number
  width: number
  height: number
  /** The icon's corner radius. */
  radius: number
}

/** Where a zoom starts from: the icon tapped, as it is on screen. */
export interface ZoomOrigin {
  rect: ZoomRect | null
}

/** Who a zoom is for: only that screen hides behind it. */
export type ZoomOwner = "compositor" | "link" | "wait"

/**
 * Opening, the way a phone's launcher opens an app: most of the way in its first frames (60% of the screen's width
 * within 100 ms), then settling into place. Measured on One UI's launcher.
 */
export const ZOOM_DURATION_MS = 280
export const ZOOM_EASING = Easing.bezier(0.05, 0.3, 0.3, 1)
/** Closing: the page shrinks a moment before it fades onto the surface, which settles into the icon. */
export const ZOOM_CLOSE_DURATION_MS = 300
export const ZOOM_CLOSE_EASING = Easing.bezier(0.4, 0, 0.2, 1)
/** Closing, the surface keeps the screen's shape until this close to the icon, then squares off into it. */
const SQUARE_OFF_END = 0.25

/**
 * 0: at the icon, 1: the whole screen. `phase` is "idle" (nothing shown), "pending" (waiting for the surface to start it),
 * "opening", "open" (at full screen, under the screen it opened), "closing" or "closed" (shrunk into the icon, the
 * screen gone).
 */
export type ZoomPhase = "idle" | "pending" | "opening" | "open" | "closing" | "closed"
export const zoomProgress: SharedValue<number> = makeMutable(1)
export const zoomPhase: SharedValue<ZoomPhase> = makeMutable<ZoomPhase>("idle")
export const zoomOwner: SharedValue<ZoomOwner | null> = makeMutable<ZoomOwner | null>(null)
/** The rectangle at progress 0, in window coordinates; `width` 0 means none: it grows from the screen's middle. */
export const zoomFrom: SharedValue<ZoomRect> = makeMutable<ZoomRect>({x: 0, y: 0, width: 0, height: 0, radius: 0})
export const zoomColor: SharedValue<string> = makeMutable("#000000")
/** The window the surface fills, as the surface last laid out. */
export const zoomWindow: SharedValue<{width: number; height: number}> = makeMutable({width: 0, height: 0})

/** The zoom waiting to start, for the surface to start once it has rendered. React state. */
export const useMiniappZoomStore = create<{
  id: number
  /** Starts the zoom (once: later calls do nothing). */
  started: (() => void) | null
}>(() => ({id: 0, started: null}))

function setStarter(id: number, started: (() => void) | null) {
  useMiniappZoomStore.setState({id, started})
}

// ----- Where the next open starts from ------------------------------------------------------------------------------

const origins = new Map<string, ZoomOrigin & {at: number}>()
/** An origin left longer ago than this is from a tap that never opened. */
const ORIGIN_TTL_MS = 15_000

/** The key for the screen of a link being opened, whose miniapp isn't known yet. */
export const LINK_ZOOM_KEY = "@link"

/** Leave where the next open of `key` (a package name, or LINK_ZOOM_KEY) starts from. */
export function setMiniappZoomOrigin(key: string, origin: ZoomOrigin): void {
  origins.set(key, {...origin, at: Date.now()})
}

/** Where the open of `key` starts from, once. */
export function takeMiniappZoomOrigin(key: string): ZoomOrigin | null {
  const origin = origins.get(key)
  origins.delete(key)
  if (!origin || Date.now() - origin.at > ORIGIN_TTL_MS) return null
  return origin
}

// ----- Icons on screen, to close into ---------------------------------------------------------------------------------

type IconView = ComponentRef<typeof View>
interface RegisteredIcon {
  view: IconView
  radius: number
}
const icons = new Map<string, Set<RegisteredIcon>>()

/**
 * An icon on screen that a miniapp's screen closes into while it is there. Returns its unregister. Home's grid and
 * search's rows register theirs.
 */
export function registerMiniappIcon(packageName: string, icon: RegisteredIcon): () => void {
  let set = icons.get(packageName)
  if (!set) icons.set(packageName, (set = new Set()))
  set.add(icon)
  return () => {
    set.delete(icon)
    if (set.size === 0 && icons.get(packageName) === set) icons.delete(packageName)
  }
}

interface WindowSize {
  width: number
  height: number
}

/** The icon's rectangle in the window, read synchronously; null when it isn't laid out or is off screen. */
export function miniappIconRect(
  view: IconView | null | undefined,
  radius: number,
  window?: WindowSize,
): ZoomRect | null {
  const measurable = view as unknown as {
    getBoundingClientRect?: () => {x: number; y: number; width: number; height: number}
  }
  if (!measurable?.getBoundingClientRect) return null
  let box: {x: number; y: number; width: number; height: number}
  try {
    box = measurable.getBoundingClientRect()
  } catch {
    return null
  }
  if (!(box.width > 0 && box.height > 0)) return null
  if (window) {
    const visible = box.x + box.width > 0 && box.y + box.height > 0 && box.x < window.width && box.y < window.height
    if (!visible) return null
  }
  return {x: box.x, y: box.y, width: box.width, height: box.height, radius}
}

/** Where a closing screen of `packageName` goes: an icon of it on screen now, if there is one. */
export function visibleMiniappIcon(packageName: string, window: WindowSize): ZoomOrigin | null {
  const set = icons.get(packageName)
  if (!set) return null
  // The latest registered first: search's row over Home's tile while search is up.
  for (const icon of [...set].reverse()) {
    const rect = miniappIconRect(icon.view, icon.radius, window)
    if (rect) return {rect}
  }
  return null
}

// ----- Playing it -----------------------------------------------------------------------------------------------------

let nextId = 1
let startedId = 0

function setFrom(origin: ZoomOrigin | null) {
  zoomFrom.value = origin?.rect ?? {x: 0, y: 0, width: 0, height: 0, radius: 0}
}

// The JS thread's own copy of the owner and phase: reading a shared value from JS waits on the UI thread, which
// costs the zoom a frame.
let jsOwner: ZoomOwner | null = null
let jsPhase: ZoomPhase = "idle"
const phaseListeners = new Set<() => void>()

function setPhase(phase: ZoomPhase) {
  jsPhase = phase
  zoomPhase.value = phase
  for (const listener of [...phaseListeners]) listener()
}

/** The UI thread moved the phase on (a zoom ended): mirror it here. */
function phaseReached(id: number, phase: ZoomPhase, done: () => void) {
  if (playing === id) {
    jsPhase = phase
    for (const listener of [...phaseListeners]) listener()
  }
  done()
}

let playing = 0

/**
 * A timing from `from` to `to` that starts on the frame it is first drawn. A timing started on an idle UI thread takes
 * its start from the last frame drawn, maybe long before, and its first frame would jump that far ahead; a first,
 * instant step holding `from` absorbs that, and the motion is timed from the frame after.
 */
export function timedFrom(
  from: number,
  to: number,
  config: Parameters<typeof withTiming>[1],
  callback: (finished?: boolean) => void,
): number {
  "worklet"
  return withSequence(
    withTiming(from, {duration: 1, reduceMotion: ReduceMotion.System}),
    withTiming(to, config, callback),
  )
}

/**
 * Grow the surface from `origin` to the whole screen, then call `done` (on the JS thread). The owner's screen shows
 * at once when it gets there, on the UI thread; `done` is for what may run only once nothing moves (creating the
 * WebView). With the system's reduce-motion setting on it is there at once.
 */
export function playMiniappZoomOpen(
  owner: ZoomOwner,
  origin: ZoomOrigin | null,
  color: string,
  done: () => void,
): void {
  const id = nextId++
  playing = id
  jsOwner = owner
  zoomOwner.value = owner
  zoomColor.value = color
  setFrom(origin)
  zoomProgress.value = 0
  // Hidden until the surface has rendered and starts it.
  setPhase("pending")
  const ended = () => phaseReached(id, "open", done)
  const start = () => {
    // No React update here: it would commit on the UI thread in the zoom's first frames.
    if (startedId === id || playing !== id) return
    startedId = id
    setPhase("opening")
    // The surface shows at the icon first; it moves from the UI frame after, so a frame held by drawing it never
    // makes the timing jump.
    scheduleOnUI(() => {
      "worklet"
      requestAnimationFrame(() => {
        if (zoomPhase.value !== "opening" || zoomProgress.value !== 0) return
        zoomProgress.value = timedFrom(
          0,
          1,
          {duration: ZOOM_DURATION_MS, easing: ZOOM_EASING, reduceMotion: ReduceMotion.System},
          (finished) => {
            "worklet"
            if (!finished) return
            // The owner's screen is drawn from this frame (useMiniappZoomContentStyle): the surface stays under it.
            zoomPhase.value = "open"
            scheduleOnRN(ended)
          },
        )
      })
    })
  }
  setStarter(id, start)
}

/**
 * Shrink the owner's screen back into `origin` (or, with none, a little toward the middle as it fades), then call
 * `done`; the surface stays there, in the icon's place, until `settleMiniappZoom` once the screen is gone. It starts
 * moving two UI frames later, so the changes that set it up are drawn before anything moves.
 */
export function playMiniappZoomClose(
  owner: ZoomOwner,
  origin: ZoomOrigin | null,
  color: string,
  done: () => void,
): void {
  const id = nextId++
  playing = id
  jsOwner = owner
  zoomOwner.value = owner
  zoomColor.value = color
  setFrom(origin)
  setStarter(id, null)
  zoomProgress.value = 1
  setPhase("closing")
  const ended = () => phaseReached(id, "closed", done)
  // Counted on the UI thread: drawing the set-up (the page through a layer) can hold a frame there, and a
  // timing started before that frame would jump ahead by it.
  scheduleOnUI(() => {
    "worklet"
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (zoomPhase.value !== "closing" || zoomProgress.value !== 1) return
        zoomProgress.value = timedFrom(
          1,
          0,
          {duration: ZOOM_CLOSE_DURATION_MS, easing: ZOOM_CLOSE_EASING, reduceMotion: ReduceMotion.System},
          (finished) => {
            "worklet"
            if (!finished) return
            zoomPhase.value = "closed"
            scheduleOnRN(ended)
          },
        )
      })
    })
  })
}

/**
 * The owner's screen has come or gone for good: the surface under it goes. Called a frame after the screen took its
 * place (or unmounted), so nothing shows through in between.
 */
export function settleMiniappZoom(owner: ZoomOwner): void {
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (jsOwner !== owner) return
      if (jsPhase === "open" || jsPhase === "closed") setPhase("idle")
    }),
  )
}

/**
 * The owner's screen went while its zoom was waiting, playing or just over (a link that can't be opened, a wait that
 * ended): the surface goes with it, at once. Nothing else takes it down: a zoom left to play ends as a surface the
 * size of the window, with its capsule, over wherever the person is.
 */
export function dismissMiniappZoom(owner: ZoomOwner): void {
  if (jsOwner !== owner) return
  if (jsPhase !== "pending" && jsPhase !== "opening" && jsPhase !== "open") return
  // Its start and its end, if they are still to come, are no longer a zoom's.
  playing = nextId++
  setStarter(playing, null)
  cancelAnimation(zoomProgress)
  setPhase("idle")
}

/**
 * The owner's screen is about to mount for a zoom: hidden from its first frame, before the zoom itself starts (once it
 * has mounted, and the surface has rendered).
 */
export function prepareMiniappZoom(owner: ZoomOwner): void {
  playing = nextId++
  jsOwner = owner
  zoomOwner.value = owner
  setPhase("pending")
}

/** The owner's screen opens without the zoom (in place over another screen): nothing hides it. */
export function releaseMiniappZoom(owner: ZoomOwner): void {
  if (jsOwner !== owner) return
  if (jsPhase !== "opening" && jsPhase !== "pending" && jsPhase !== "closing") setPhase("idle")
}

/**
 * Where the surface is at `progress`: a page of the screen's shape, as wide as the icon and centred on it (or a box in
 * the middle), growing to the window. It keeps the screen's shape all the way, so it is the window scaled and moved,
 * and what sits on it (the capsule) scales with it. Closing (`squareOff`), it squares off into the icon itself in its
 * last stretch, where the page on it has already faded.
 */
export function zoomRectAt(progress: number, from: ZoomRect, window: WindowSize, squareOff = false): ZoomRect {
  "worklet"
  const aspect = window.width > 0 ? window.height / window.width : 1
  let start: ZoomRect
  if (from.width > 0) {
    const height = from.width * aspect
    // Squaring off: 1 at the icon, 0 from SQUARE_OFF_END on.
    const k = squareOff ? Math.max(0, 1 - progress / SQUARE_OFF_END) : 0
    const h = height + (from.height - height) * k
    start = {x: from.x, y: from.y + from.height / 2 - h / 2, width: from.width, height: h, radius: from.radius}
  } else {
    start = {
      x: window.width * 0.2,
      y: window.height * 0.2,
      width: window.width * 0.6,
      height: window.height * 0.6,
      radius: 24,
    }
  }
  const p = progress
  return {
    x: start.x + (0 - start.x) * p,
    y: start.y + (0 - start.y) * p,
    width: start.width + (window.width - start.width) * p,
    height: start.height + (window.height - start.height) * p,
    radius: start.radius * (1 - p),
  }
}

/**
 * Resolves once the zoom an open is about to play has finished (or none started within a few frames), for work that
 * would otherwise land on the UI thread mid-motion: a runtime's start, and the store updates it brings.
 */
export function afterMiniappZoom(): Promise<void> {
  return new Promise((resolve) => {
    const running = () => jsPhase === "pending" || jsPhase === "opening"
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      phaseListeners.delete(listener)
      clearTimeout(cap)
      resolve()
    }
    const listener = () => {
      if (!running()) finish()
    }
    // The longest it waits: a zoom and its wait for the icon.
    const cap = setTimeout(finish, ZOOM_DURATION_MS + 400)
    // An open's zoom starts once its screen mounts: if none has a few frames on, there is none to wait for.
    let frames = 0
    const check = () => {
      if (finished) return
      if (running()) {
        phaseListeners.add(listener)
        return
      }
      if (++frames > 4) finish()
      else requestAnimationFrame(check)
    }
    check()
  })
}

/**
 * A switcher card's screenshot growing to the screen (effects/SwitcherCardZoom.tsx) at `p` (0: the card, 1: the
 * window): the window-sized clip's transform and corner radius, and the screenshot's counter-scale inside it, so it
 * covers the clip unsquashed, as on the card. The identity at 1.
 */
export function cardZoomFrame(p: number, from: ZoomRect, window: {width: number; height: number}) {
  "worklet"
  const W = window.width > 0 ? window.width : 1
  const H = window.height > 0 ? window.height : 1
  const x = from.x * (1 - p)
  const y = from.y * (1 - p)
  const width = from.width + (W - from.width) * p
  const height = from.height + (H - from.height) * p
  const sx = width / W
  const sy = height / H
  // The screenshot covers the clip, as the card's does (contentFit "cover"): one scale for both axes.
  const k = Math.max(sx, sy)
  return {
    clip: [{translateX: x + width / 2 - W / 2}, {translateY: y + height / 2 - H / 2}, {scaleX: sx}, {scaleY: sy}],
    // The clip's radius before its scale, so it is the card's on screen (horizontally; the axes differ by a few %).
    radius: (from.radius * (1 - p)) / (sx > 0 ? sx : 1),
    image: [{scaleX: k / sx}, {scaleY: k / sy}],
  }
}
