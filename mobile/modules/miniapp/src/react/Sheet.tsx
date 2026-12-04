/**
 * A bottom sheet: it slides up over the screen, and every way out (its close button, the backdrop, Escape, the phone's
 * back gesture) slides it down first, then tells its owner. Each mounted sheet is one history entry, so Android's back
 * gesture closes the sheet and leaves the screen under it in place. Drawn by the SDK's own stylesheet
 * (`miniappUiStyles`), the same in every miniapp.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"

import {useHistoryState} from "./useHistoryState"
import {CloseIcon} from "./icons"
import {useMiniappUiStyles} from "./miniappUiStyles"

/** How long a dismissed sheet takes to slide away; keep in step with `mentra-sheet-out` in the stylesheet. */
export const SHEET_EXIT_MS = 240

/** What a sheet reports, for a miniapp's own logs: how it was closed, by its title (or `logLabel`). */
export type SheetLog = (
  event: "close" | "closed by back" | "closed by escape" | "closed by backdrop",
  detail: {title: string},
) => void

const SheetLogContext = createContext<SheetLog | null>(null)

/** Gives every sheet inside a way to report how it was closed (a miniapp's UI log). */
export function SheetLogProvider({log, children}: {log: SheetLog; children: ReactNode}) {
  return <SheetLogContext.Provider value={log}>{children}</SheetLogContext.Provider>
}

const releases = new Set<() => Promise<void>>()

/** Resolves once every sheet's asynchronous history pop has landed: a redirect waits for it before navigating. */
export async function settleSheetHistory(): Promise<void> {
  await Promise.all([...releases].map((release) => release()))
}

function useSheetHistory(key: string) {
  const [open, setOpen] = useHistoryState(key, false)
  const mountEpoch = useRef(0)
  useLayoutEffect(() => {
    const epoch = ++mountEpoch.current
    setOpen(true)
    let pending: Promise<void> | undefined
    const release = (): Promise<void> => {
      if (pending) return pending
      pending = new Promise<void>((resolve) => {
        const complete = () => {
          window.removeEventListener("popstate", complete)
          releases.delete(release)
          resolve()
        }
        window.addEventListener("popstate", complete, {once: true})
        // Read the landed state, not the last React render: a route replacement or a native back can already have
        // consumed the entry before cleanup runs.
        setOpen((current) => {
          if (!current) complete()
          return false
        })
      })
      return pending
    }
    releases.add(release)
    // Something other than the sheet's own ways out can remove it (a call ending): the release stays registered until
    // its pop lands, so a redirect can wait for the same work.
    return () => {
      // StrictMode replays mount effects at once in development: only a real unmount releases the entry.
      queueMicrotask(() => {
        if (mountEpoch.current === epoch) void release()
        else releases.delete(release)
      })
    }
  }, [setOpen])
  return [open, setOpen] as const
}

/**
 * Dismisses the sheet around the caller the way its close button does, then runs `then`. A row that leaves the screen
 * (the account sheet's Settings) navigates in `then`, once the sheet is off screen: iOS keeps a picture of the page at
 * the moment of navigation for its back swipe, and a sheet still showing there would reappear on the way back.
 */
const SheetDismissContext = createContext<((then?: () => void) => void) | null>(null)

export function useSheetDismiss(): (then?: () => void) => void {
  const dismiss = useContext(SheetDismissContext)
  if (!dismiss) throw new Error("useSheetDismiss is used outside a Sheet")
  return dismiss
}

export interface SheetProps {
  title: string
  onClose: () => void
  closeLabel?: string
  /** What the logs name this sheet; defaults to the title (a personal title, the account's name, passes a fixed one). */
  logLabel?: string
  /** Drawn before the title, e.g. the account sheet's avatar. */
  leading?: ReactNode
  className?: string
  children: ReactNode
}

export function Sheet({title, onClose, closeLabel = "Close", leading, className = "", logLabel, children}: SheetProps) {
  useMiniappUiStyles()
  const log = useContext(SheetLogContext)
  const titleId = useId()
  const [historyOpen, setHistoryOpen] = useSheetHistory(`mentra-sheet:${titleId}`)
  const historyWasOpen = useRef(false)
  const historyOpenRef = useRef(historyOpen)
  historyOpenRef.current = historyOpen
  const pendingFinish = useRef<(() => void) | null>(null)
  const logTitle = logLabel ?? title
  const logRef = useRef(log)
  logRef.current = log
  const report = useCallback((event: Parameters<SheetLog>[0]) => logRef.current?.(event, {title: logTitle}), [logTitle])
  const sheetRef = useRef<HTMLElement>(null)
  const restoreFocus = useRef<HTMLElement | null>(null)
  // Owners re-create `onClose` on every render: it is read through a ref, so the keyboard effect stays mounted once.
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const [leaving, setLeaving] = useState(false)
  const leavingRef = useRef(false)
  const exitTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const exitFrame = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (exitTimer.current) clearTimeout(exitTimer.current)
      if (exitFrame.current !== null) cancelAnimationFrame(exitFrame.current)
    },
    [],
  )
  const dismiss = useCallback(
    (then?: () => void) => {
      if (leavingRef.current) return
      leavingRef.current = true
      const finish = () => {
        const complete = () => {
          pendingFinish.current = null
          then?.()
          onCloseRef.current()
        }
        // A dismissal pops the sheet's entry too: wait for that before navigating, or it could pop the new route.
        if (historyOpenRef.current) pendingFinish.current = complete
        else complete()
      }
      setHistoryOpen(false)
      // `then` runs once the sheet's last frame off screen has been drawn.
      const afterDrawn = () => {
        exitFrame.current = requestAnimationFrame(() => {
          exitFrame.current = requestAnimationFrame(finish)
        })
      }
      setLeaving(true)
      const reduceMotion =
        typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
      if (reduceMotion) {
        if (!then) return finish()
        afterDrawn()
        return
      }
      exitTimer.current = setTimeout(then ? afterDrawn : finish, SHEET_EXIT_MS)
    },
    [setHistoryOpen],
  )
  const close = useCallback(() => dismiss(), [dismiss])

  useEffect(() => {
    if (historyOpen) historyWasOpen.current = true
    else if (pendingFinish.current) pendingFinish.current()
    else if (historyWasOpen.current && !leavingRef.current) {
      report("closed by back")
      close()
    }
  }, [historyOpen, close, report])

  useEffect(() => {
    restoreFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const sheet = sheetRef.current
    const focusable = () =>
      Array.from(
        sheet?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ) || [],
      )
    // Without preventScroll, WebKit scrolls the screen to bring the button into view while the sheet still slides up.
    focusable()[0]?.focus({preventScroll: true})
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        report("closed by escape")
        close()
      }
      if (event.key !== "Tab") return
      const items = focusable()
      if (!items.length) return
      const first = items[0]
      const last = items[items.length - 1]!
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("keydown", onKeyDown)
      restoreFocus.current?.focus({preventScroll: true})
    }
  }, [close, report])

  return (
    <div
      className={`mentra-sheet-backdrop ${leaving ? "leaving" : ""}`}
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return
        report("closed by backdrop")
        close()
      }}>
      <section
        ref={sheetRef}
        className={`mentra-sheet ${leaving ? "leaving" : ""} ${className}`}
        // Once dismissed, nothing inside acts: a late tap during the slide-out must not do anything.
        inert={leaving}
        onClickCapture={(event) => {
          if (!leavingRef.current) return
          event.preventDefault()
          event.stopPropagation()
        }}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}>
        <span className="mentra-sheet-handle" />
        <div className="mentra-sheet-title">
          {leading}
          <h2 id={titleId}>{title}</h2>
          <button
            type="button"
            className="mentra-sheet-close"
            onClick={() => {
              report("close")
              close()
            }}
            aria-label={closeLabel}>
            <CloseIcon />
          </button>
        </div>
        <SheetDismissContext.Provider value={dismiss}>{children}</SheetDismissContext.Provider>
      </section>
    </div>
  )
}
