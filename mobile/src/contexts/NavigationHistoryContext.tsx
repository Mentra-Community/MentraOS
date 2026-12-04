import {useFocusEffect, useNavigation, usePreventRemove, type NativeStackNavigationProp} from "expo-router"
import {useCallback, useEffect, useRef, useState} from "react"
import {Platform} from "react-native"
import {CommonActions, type ParamListBase} from "expo-router/react-navigation"

import {useNavigationStore} from "@/stores/navigation"

// screens that call this function will prevent the back button from being pressed:
// Only the iOS removal listener passes an event, once the screen has been removed (expo-router
// emits "removed" after the screen unmounts). A handler that gets one must not goBack() again:
// that would pop the screen underneath too.
export type PreventBackEvent = {actionType: string}

export const focusEffectPreventBack = (backFn?: (event?: PreventBackEvent) => void, iosDontPreventBack?: boolean) => {
  const incPreventBack = useNavigationStore((s) => s.incPreventBack)
  const decPreventBack = useNavigationStore((s) => s.decPreventBack)
  const setAndroidBackFn = useNavigationStore((s) => s.setAndroidBackFn)
  const navigation = useNavigation()
  const backFnRef = useRef(backFn)
  backFnRef.current = backFn

  // On iOS the native swipe and every other removal bypass the store; report them to backFn.
  // expo-router 58 has no beforeRemove: "removed" fires after the screen unmounts, and after
  // effect cleanup, so the unsubscription waits a microtask.
  if (Platform.OS === "ios") {
    useEffect(() => {
      const unsubscribe = navigation.addListener("removed", (event) => {
        backFnRef.current?.({actionType: event.data?.action?.type ?? ""})
      })
      return () => queueMicrotask(unsubscribe)
    }, [navigation])
  }

  // don't prevent back on ios if iosDontPreventBack is true:
  if (iosDontPreventBack && Platform.OS === "ios") {
    return
  }

  useFocusEffect(
    useCallback(() => {
      incPreventBack()
      if (backFn) {
        setAndroidBackFn(() => backFn())
      }
      return () => {
        decPreventBack()
      }
    }, [incPreventBack, decPreventBack, backFn]),
  )
}

/**
 * iOS: runs `capture` as the user starts swiping back from this screen, while it is still mounted.
 * focusEffectPreventBack's handler only runs once the screen has been removed and unmounted, too
 * late to read its views, so a screen that saves a picture of itself on the way out does it here.
 * The swipe can still be cancelled: `capture` must only record, never navigate or tear down.
 *
 * The native stack reports a screen starting to disappear the same way whether it is leaving or
 * being covered by a push; only one that leaves is still the focused route at that moment. A
 * removal dispatched from JS (goBack() and the like) is not reported here: whoever dispatches it
 * captures first, as the capsule's and the settings screen's own exits do.
 */
export function useCaptureOnNativeBack(capture: () => void) {
  const navigation = useNavigation<NativeStackNavigationProp<ParamListBase>>()
  const captureRef = useRef(capture)
  captureRef.current = capture

  useEffect(() => {
    if (Platform.OS !== "ios") return
    return navigation.addListener("transitionStart", (event) => {
      if (event.data.closing && navigation.isFocused()) captureRef.current()
    })
  }, [navigation])
}

// Stable identity so focusEffectPreventBack's focus effect (keyed on backFn)
// runs once per focus instead of on every render of the locked screen.
const noopBack = () => {}

/**
 * Hard-locks a one-way screen: no back gesture, no hardware back, no inherited
 * back handler. Use it on screens that deliberately render no back affordance
 * at all and that strand the user if they are left mid-flow (Mentra Live OTA).
 *
 * focusEffectPreventBack() on its own leaves two ways out:
 *
 *  - Android: `androidBackFn` is a single global slot that decPreventBack only
 *    clears once the prevent-back count reaches zero. A screen we were pushed
 *    on top of (any capsule host) is still holding that slot when it blurs, and
 *    NavigationHost runs whatever is in it on hardware/gesture back — which
 *    pops us off this screen. Claiming the slot with a no-op closes that path.
 *  - iOS: the stack's `gestureEnabled` is a navigator-wide default of
 *    `forceGestureEnabled || !preventBack`, so anything still holding
 *    `forceGestureEnabled` (a miniapp host mid-teardown) re-enables the edge
 *    swipe for every screen. A per-screen option beats the navigator default
 *    and cannot be turned back on from elsewhere.
 */
export const focusEffectLockScreen = () => {
  const navigation = useNavigation()

  focusEffectPreventBack(noopBack)

  useFocusEffect(
    useCallback(() => {
      // expo-router types useNavigation() against the generic navigator, which
      // doesn't surface the native stack's gestureEnabled option.
      const setGesture = navigation.setOptions as (options: {gestureEnabled?: boolean}) => void
      setGesture({gestureEnabled: false})
      return () => setGesture({gestureEnabled: undefined})
    }, [navigation]),
  )

  // Backstop for a back action dispatched in JS rather than by the gesture.
  // Only GO_BACK/POP are blocked: a locked screen still has to be able to leave
  // through its own controls, and those go out as REPLACE/POP_TO_TOP/POP_TO
  // (goBack() is never one of the exits). Blocking removal outright would
  // strand the user on the screen for good, so any other action is let through.
  const [blockingRemoval, setBlockingRemoval] = useState(true)
  usePreventRemove(blockingRemoval, ({data, repeat}) => {
    if (data.action.type === "GO_BACK" || data.action.type === "POP") return
    setBlockingRemoval(false)
    repeat()
  })
}

export function usePushUnder() {
  const navigation = useNavigation()

  return useCallback(
    (path: string, params?: any) => {
      console.info("NAV: pushUnder()", path)
      const {history, historyParams} = useNavigationStore.getState()

      const currentIndex = history.length - 1
      const currentPath = history[currentIndex]
      const currentParams = historyParams[currentIndex]

      // Build routes WITHOUT the current one
      const previousRoutes = history.slice(0, -1).map((p, i) => ({
        name: p,
        params: historyParams[i],
      }))

      const newRoutes = [
        ...previousRoutes,
        {name: path, params}, // new "under" route
        {name: currentPath, params: currentParams}, // current screen stays on top
      ]

      navigation.dispatch(
        CommonActions.reset({
          index: newRoutes.length - 1,
          routes: newRoutes,
        }),
      )

      // insert new path right before current in history
      const newHistory = [...history]
      const newHistoryParams = [...historyParams]
      newHistory.splice(currentIndex, 0, path)
      newHistoryParams.splice(currentIndex, 0, params)
      useNavigationStore.setState({
        history: newHistory,
        historyParams: newHistoryParams,
      })
    },
    [navigation],
  )
}

export function usePushPrevious() {
  const pushUnder = usePushUnder()

  return useCallback(
    (index: number = 0) => {
      console.info("NAV: pushPrevious()")
      const {history, historyParams, clearHistoryAndGoHome, push} = useNavigationStore.getState()

      const last = index + 2
      const lastRouteIndex = history.length - last
      const lastRoute = history[lastRouteIndex]
      const lastRouteParams = historyParams[lastRouteIndex]

      // build routes without the last n routes
      const n = index + 2
      let updatedRoutes = history.slice(0, -n)
      let updatedRoutesParams = historyParams.slice(0, -n)

      // re-add the soon-to-be-current route
      updatedRoutes.push(lastRoute)
      updatedRoutesParams.push(lastRouteParams)

      clearHistoryAndGoHome()

      if (lastRoute === "/home") return

      if (updatedRoutes[0] === "/home") {
        updatedRoutes.shift()
        updatedRoutesParams.shift()
      }

      updatedRoutes.reverse()
      updatedRoutesParams.reverse()
      console.log("NAV: updatedRoutes", updatedRoutes)
      console.log("NAV: updatedRoutesParams", updatedRoutesParams)

      // inline pushList logic
      const first = updatedRoutes.shift()!
      const firstParams = updatedRoutesParams.shift()
      push(first, firstParams)

      // pushUnder the rest in reverse order (already reversed above, so iterate backward)
      for (let i = updatedRoutes.length - 1; i >= 0; i--) {
        pushUnder(updatedRoutes[i], updatedRoutesParams[i])
      }
    },
    [pushUnder],
  )
}
