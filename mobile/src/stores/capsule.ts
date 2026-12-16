import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentRef,
  type RefObject,
} from "react"
import {Image as RNImage, PixelRatio, Platform, View} from "react-native"
import {captureRef} from "react-native-view-shot"
import * as ImageManipulator from "expo-image-manipulator"
import {create} from "zustand"

import {focusEffectPreventBack, useCaptureOnNativeBack} from "@/contexts/NavigationHistoryContext"
import {useNavigationStore} from "@/stores/navigation"
import {useSaferAreaInsets} from "@/contexts/SaferAreaContext"
import {captureScreenshot} from "@/effects/CapsuleMenu"
import {BgTimer, engine} from "@mentra/engine"
import type {MiniappChrome, MiniappChromeEvent} from "@mentra/engine/miniapp-view"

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
  /** The Back, action and tabs the miniapp's page declared, which the capsule draws for it. */
  chrome?: MiniappChrome
  /** One of them was pressed. */
  onChromePress?: (event: MiniappChromeEvent) => void
}

interface CapsuleStore {
  active: CapsuleRegistration | null
  setActive: (reg: CapsuleRegistration | null) => void
}

export const useCapsuleStore = create<CapsuleStore>((set) => ({
  active: null,
  setActive: (reg) => set({active: reg}),
}))

/** What a hosted screen gives its host's capsule: the chrome it declares, and where its presses go. */
export interface HostedChrome {
  chrome: MiniappChrome
  onChromePress: (event: MiniappChromeEvent) => void
}

/**
 * Given to each screen an offline miniapp's host (`OfflineAppHost`) stacks. The host owns that miniapp's capsule, so a
 * screen there registers none of its own: the one on top of the host's stack (`front`) gives the host its chrome, and
 * the host's capsule draws it. A screen of the app's own routes has none, and registers its capsule itself.
 */
export interface HostedCapsule {
  front: boolean
  /** `owner` gives its chrome, or takes back what it gave with null. */
  setChrome: (owner: object, chrome: HostedChrome | null) => void
}

export const HostedCapsuleContext = createContext<HostedCapsule | null>(null)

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
  chrome?: MiniappChrome
  onChromePress?: (event: MiniappChromeEvent) => void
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
  chrome,
  onChromePress,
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

  // Read through a ref, so a new callback each render doesn't register the capsule again.
  const onChromePressRef = useRef(onChromePress)
  onChromePressRef.current = onChromePress
  const pressChrome = useCallback((event: MiniappChromeEvent) => onChromePressRef.current?.(event), [])

  // In an offline miniapp's host, the host's capsule is the one shown: give it this screen's chrome while the screen is
  // in front, rather than registering a capsule the host's would replace.
  const hosted = useContext(HostedCapsuleContext)
  const [owner] = useState(() => ({}))
  const hostedFront = !!hosted?.front
  const setHostedChrome = hosted?.setChrome
  useEffect(() => {
    if (!setHostedChrome || !hostedFront || !chrome) return undefined
    setHostedChrome(owner, {chrome, onChromePress: pressChrome})
    return () => setHostedChrome(owner, null)
  }, [setHostedChrome, hostedFront, chrome, pressChrome, owner])

  // Register / update / unregister the capsule entry in the store.
  const routesKey = visibleOnRoutes?.join("|") ?? ""
  const inHost = !!hosted
  useEffect(() => {
    if (inHost) return undefined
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
      chrome,
      onChromePress: pressChrome,
    })
    return () => {
      const current = useCapsuleStore.getState().active
      if (current?.packageName === packageName && current?.viewShotRef === viewShotRef) {
        useCapsuleStore.getState().setActive(null)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    packageName,
    viewShotRef,
    appNameOverride,
    iconUrlOverride,
    routesKey,
    handleRightPress,
    handleLeftPress,
    offsetTop,
    offsetRight,
    chrome,
    pressChrome,
    inHost,
  ])
}
