/**
 * Minimal stack router backed by the browser History API.
 *
 * History API is the SINGLE source of truth. push() calls
 * history.pushState; pop() calls history.back(). React stack state is
 * mutated only by the popstate handler. This avoids the double-animation
 * race where (a) the iOS WKWebView native back-swipe gesture fires
 * popstate AND animates the WebView slide AND (b) a programmatic
 * setStack() simultaneously runs motion's exit animation — the user
 * sees AddPlace slide off twice.
 *
 * The host wraps this WebView with `allowsBackForwardNavigationGestures
 * = webViewCanGoBack`, so when our stack has >1 entry the native iOS
 * edge-swipe is enabled and drives the back action via popstate. When
 * the stack has 1 entry the host disables the WebView gesture and
 * enables React Navigation's route-level swipe — so swiping from the
 * root takes the user out of the mini app.
 */

import {type ReactNode, createContext, useCallback, useContext, useEffect, useRef, useState} from "react"

export type Route =
  | {name: "navigation"}
  | {name: "add-place"; presetType?: "home" | "work"}
  | {name: "settings"}

// Lets feature-level popstate handlers (e.g. LocationSearch's
// back-to-close-drawer) tell the router "I just consumed this back
// press — don't pop the route stack." Kept for backward compatibility
// with existing call sites (LocationSearch). New code should prefer
// `registerBackInterceptor` below, which avoids popstate listener
// ordering races.
let suppressNextRouterPop = false
export function suppressNextRouterPopOnce(): void {
  console.log("[router] suppressNextRouterPopOnce() called")
  suppressNextRouterPop = true
}
// Reset the suppress flag without consuming a popstate. For callers that
// set the flag in anticipation of a history.back() that then throws (or
// otherwise never fires popstate) — leaving the flag armed would swallow
// the user's next genuine back press.
export function clearSuppressNextRouterPop(): void {
  console.log("[router] clearSuppressNextRouterPop() called")
  suppressNextRouterPop = false
}

/**
 * Back-press interceptor. Registered handlers run inside the router's
 * own popstate listener (no second window listener needed), so there's
 * no race over which listener wins. If any handler returns `true`, the
 * router skips popping the route stack — i.e. the handler "consumed"
 * the back press.
 *
 * Why this exists: stacking two `window.addEventListener("popstate")`
 * calls is fragile because popstate's capture/bubble phase doesn't
 * apply to events dispatched directly on `window` — listeners fire in
 * registration order. The router mounts first, so it always won the
 * race. Going through a registry guarantees feature handlers run
 * before the router's stack-mutation logic regardless of mount order.
 */
type BackInterceptor = (e: PopStateEvent) => boolean
const backInterceptors = new Set<BackInterceptor>()
export function registerBackInterceptor(fn: BackInterceptor): () => void {
  backInterceptors.add(fn)
  return () => {
    backInterceptors.delete(fn)
  }
}

type RouterContextValue = {
  route: Route
  push: (r: Route) => void
  pop: () => void
  /** Show this route whatever is on top (the `ui_navigate` action): the root unwinds the stack, a page replaces the
   *  one on top of the root or is pushed over it. */
  goTo: (r: Route) => void
}

/** The router's route for a `ui_navigate` route (shared/uiPages.ts); null for one it doesn't know. "/search" is the
 *  root, whose search field then takes the focus. */
export function routeFor(path: string): Route | null {
  switch (path) {
    case "/":
    case "/search":
      return {name: "navigation"}
    case "/add-place":
      return {name: "add-place"}
    case "/add-place/home":
      return {name: "add-place", presetType: "home"}
    case "/add-place/work":
      return {name: "add-place", presetType: "work"}
    case "/settings":
      return {name: "settings"}
    default:
      return null
  }
}

const RouterContext = createContext<RouterContextValue | null>(null)

export function RouterProvider({children}: {children: ReactNode}) {
  const [stack, setStack] = useState<Route[]>([{name: "navigation"}])
  const route = stack[stack.length - 1]
  const depth = useRef(1)
  depth.current = stack.length

  // Seed the History API cursor on first mount. Replace (not push) so
  // we don't add a phantom entry at depth 0. Side-effects belong in
  // useEffect, NOT in useState's initialiser — initialisers can run
  // multiple times in StrictMode + concurrent rendering, which would
  // fire replaceState repeatedly and could race with later pushes.
  useEffect(() => {
    try {
      history.replaceState({route: "navigation"}, "")
    } catch {
      /* no-op: WebView may not allow replaceState in some sandboxes */
    }
  }, [])

  const push = useCallback((r: Route) => {
    // history.pushState MUST run outside the setState updater. React
    // calls the updater multiple times in StrictMode + concurrent
    // rendering, and side-effecting inside the updater would push
    // multiple history entries — each with its own WKWebView snapshot.
    // The second snapshot can capture AddPlace mid-mount instead of the
    // home map, breaking the back-swipe preview. Mutating history
    // before the state change also means WKWebView captures the
    // *current* viewport (home) as the snapshot for the entry we're
    // leaving — which is exactly what we want to see on swipe-back.
    try {
      history.pushState({route: r.name}, "")
    } catch {
      /* no-op: WebView may not allow pushState in some sandboxes */
    }
    setStack((s) => [...s, r])
  }, [])

  // Programmatic pop just drives history.back(). The popstate handler
  // does the React state mutation, so there is exactly one code path
  // that changes `stack` regardless of whether the user swiped or we
  // called pop() ourselves.
  const pop = useCallback(() => {
    try {
      history.back()
    } catch {
      // Safety net: still pop the React stack if history.back somehow
      // fails. Better to leave the user one frame inconsistent than
      // stranded on the wrong page.
      setStack((s) => (s.length > 1 ? s.slice(0, -1) : s))
    }
  }, [])

  const goTo = useCallback(
    (r: Route) => {
      const below = depth.current - 1
      if (r.name === "navigation") {
        if (below < 1) return
        // One popstate for the whole jump; the stack is already at its root when it comes, so it trims nothing.
        setStack((s) => s.slice(0, 1))
        try {
          history.go(-below)
        } catch {
          /* no-op */
        }
        return
      }
      if (below < 1) return push(r)
      try {
        history.replaceState({route: r.name}, "")
      } catch {
        /* no-op */
      }
      setStack((s) => [...s.slice(0, -1), r])
    },
    [push],
  )

  // popstate fires on:
  //   - iOS WKWebView's native back-swipe (when allowsBackForwardNavigationGestures is on)
  //   - Android hardware back if mapped
  //   - our own pop() via history.back()
  // All three converge here. We trim one frame off the React stack to
  // match the new history cursor.
  useEffect(() => {
    function onPopState(e: PopStateEvent) {
      console.log("[router] popstate", {
        suppress: suppressNextRouterPop,
        interceptors: backInterceptors.size,
        state: e.state,
      })
      // Legacy flag-based path (LocationSearch still uses this).
      if (suppressNextRouterPop) {
        suppressNextRouterPop = false
        console.log("[router] suppress flag honored — NOT popping route stack")
        return
      }
      // Run registered interceptors. First one to return `true`
      // consumes the back press.
      for (const fn of backInterceptors) {
        try {
          if (fn(e)) {
            console.log("[router] interceptor consumed back press — NOT popping route stack")
            return
          }
        } catch (err) {
          console.warn("[router] back interceptor threw:", err)
        }
      }
      console.log("[router] popping route stack")
      setStack((s) => (s.length > 1 ? s.slice(0, -1) : s))
    }
    window.addEventListener("popstate", onPopState)
    return () => window.removeEventListener("popstate", onPopState)
  }, [])

  return (
    <RouterContext.Provider value={{route, push, pop, goTo}}>
      {children}
    </RouterContext.Provider>
  )
}

export function useRouter() {
  const ctx = useContext(RouterContext)
  if (!ctx) throw new Error("useRouter must be used inside RouterProvider")
  return ctx
}
