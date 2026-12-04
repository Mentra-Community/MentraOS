import {useCallback, useEffect, useRef, type ComponentRef, type RefObject} from "react"
import {Image as RNImage, PixelRatio, Platform, View} from "react-native"
import {captureRef} from "react-native-view-shot"
import * as ImageManipulator from "expo-image-manipulator"
import {create} from "zustand"

import {focusEffectPreventBack, useCaptureOnNativeBack} from "@/contexts/NavigationHistoryContext"
import {useNavigationStore} from "@/stores/navigation"
import {useSaferAreaInsets} from "@/contexts/SaferAreaContext"
import {captureScreenshot} from "@/effects/CapsuleMenu"
import {BgTimer, engine} from "@mentra/engine"

export interface CapsuleRegistration {
  packageName: string
  viewShotRef: RefObject<ComponentRef<typeof View> | null>
  appNameOverride?: string
  iconUrlOverride?: string
  /** Routes on which the visible capsule button should render. Empty/undefined = always visible while registered. */
  visibleOnRoutes?: string[]
  /** Close and stop the miniapp without capturing a switcher preview. */
  handleRightPress: (shouldGoBack?: boolean) => Promise<void> | void
  handleLeftPress: (shouldGoBack?: boolean) => Promise<void> | void
  offsetTop?: number
  offsetRight?: number
}

interface CapsuleStore {
  active: CapsuleRegistration | null
  setActive: (reg: CapsuleRegistration | null) => void
}

export const useCapsuleStore = create<CapsuleStore>((set) => ({
  active: null,
  setActive: (reg) => set({active: reg}),
}))

interface UseRegisterCapsuleArgs {
  packageName: string
  viewShotRef: RefObject<ComponentRef<typeof View> | null>
  appNameOverride?: string
  iconUrlOverride?: string
  visibleOnRoutes?: string[]
  /** Override the default screenshot+goBack behavior on Android back press. */
  onBackPress?: () => void
  /** Overlay hosts coordinate closing with their own exit animation. */
  onClosePress?: () => void
  onMinimizePress?: () => void
  offsetTop?: number
  offsetRight?: number
}

/**
 * Call from any miniapp screen that wants the global capsule button to appear
 * over its content. This hook:
 *   - Owns the screen-scoped useFocusEffect (must run inside a screen, not AllEffects).
 *   - Captures a screenshot via the screen's viewShotRef on back-navigation.
 *   - Registers metadata + the screenshot fn into useCapsuleStore so the
 *     globally-mounted <CapsuleMenu /> can render the visible button.
 */
export function useRegisterCapsule({
  packageName,
  viewShotRef,
  appNameOverride,
  iconUrlOverride,
  visibleOnRoutes,
  offsetTop,
  offsetRight,
  onBackPress,
  onClosePress,
  onMinimizePress,
}: UseRegisterCapsuleArgs) {
  const insets = useSaferAreaInsets()
  const {goBack} = useNavigationStore.getState()

  // Stable ref to insets.top so handleRightPress doesn't reallocate on every render.
  const insetsTopRef = useRef(insets.top)
  insetsTopRef.current = insets.top

  const handleRightPress = useCallback(
    (shouldGoBack?: boolean) => {
      if (onClosePress) {
        onClosePress()
        return
      }
      console.log(`CAPSULE MENU: handleRightPress() called ${shouldGoBack}`)
      if (shouldGoBack) {
        goBack()
      }
      engine.miniapps.clearForeground()
      engine.miniapps.stop(packageName)
    },
    [packageName, goBack, onClosePress],
  )

  const handleLeftPress = useCallback(
    async (shouldGoBack?: boolean) => {
      if (onMinimizePress) {
        onMinimizePress()
        return
      }
      console.log(`CAPSULE MENU: handleLeftPress() called ${shouldGoBack}`)

      await captureScreenshot(viewShotRef, packageName, insetsTopRef.current, {settle: true})
      if (shouldGoBack) {
        goBack()
      }
      engine.miniapps.clearForeground()
    },
    [packageName, viewShotRef, goBack, onMinimizePress],
  )

  // Always run focusEffectPreventBack with the same shape every render to keep
  // hook order stable inside that helper.
  //
  // Back gesture / Android back = minimize (handleLeftPress: clearForeground
  // only, app stays running:true). The explicit "X" (right) button is the only
  // thing that fully stops the app via handleRightPress. Screens that pass an
  // onBackPress (webview/local) own their own exit and never stop on back;
  // hardcoded miniapp screens (settings, store, …) rely on this default,
  // so it must minimize — not stop — to match.
  focusEffectPreventBack(
    onBackPress
      ? () => {
          onBackPress()
        }
      : () => {
          let shouldGoBack = Platform.OS === "android"
          handleLeftPress(shouldGoBack)
        },
    onBackPress ? false : true,
  )

  // On iOS the minimize above runs after the swipe has removed the screen, when viewShotRef is
  // already empty: take the switcher preview as the swipe starts instead. Screens with their own
  // back or minimize handling block the swipe or capture for themselves.
  useCaptureOnNativeBack(() => {
    if (onBackPress || onMinimizePress) return
    void captureScreenshot(viewShotRef, packageName, insetsTopRef.current)
  })

  // Register / update / unregister the capsule entry in the store.
  const routesKey = visibleOnRoutes?.join("|") ?? ""
  useEffect(() => {
    useCapsuleStore.getState().setActive({
      packageName,
      viewShotRef,
      appNameOverride,
      iconUrlOverride,
      visibleOnRoutes,
      handleRightPress,
      handleLeftPress,
      offsetTop,
      offsetRight,
    })
    return () => {
      const current = useCapsuleStore.getState().active
      if (current?.packageName === packageName && current?.viewShotRef === viewShotRef) {
        useCapsuleStore.getState().setActive(null)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [packageName, viewShotRef, appNameOverride, iconUrlOverride, routesKey, handleRightPress, handleLeftPress, offsetTop, offsetRight])
}
