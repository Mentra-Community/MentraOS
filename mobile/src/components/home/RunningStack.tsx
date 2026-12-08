import {
  sortAppsByLastOpenTime,
  useActiveBackgroundApps,
  useActiveForegroundApp,
  useForegroundApp,
  type ClientApp,
} from "@mentra/engine"
import {type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState} from "react"
import {SquircleView} from "expo-squircle-view"
import {Pressable} from "react-native"
import {withSpring} from "react-native-reanimated"

import AppIcon from "@/components/home/AppIcon"
import {RAISED_DARK} from "@/components/home/DeviceStatus"
import {Text} from "@/components/ignite"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n"
import {appSwitcherProgress} from "@/stores/appSwitcher"
import {useMiniappPresentationStore} from "@/stores/miniappLaunch"

const SHOWN = 3
const ICON = 30
const ICON_RADIUS = 8
/** The gap of bar colour around each icon, where it overlaps the one behind it. */
const RING = 1.25
const OVERLAP = 11

/**
 * The miniapps that are running, most recently opened first. The list holds still while a miniapp is launching (its
 * screen is on its way up over Home) and leaves out one that is closing, so Home doesn't change under either.
 */
export function useRunningApps(): ClientApp[] {
  const activeBackgroundApps = useActiveBackgroundApps()
  const closingPackageName = useMiniappPresentationStore((s) => s.closingPackageName)
  const backgroundApps = useMemo(
    () => activeBackgroundApps.filter((app) => app.packageName !== closingPackageName),
    [activeBackgroundApps, closingPackageName],
  )
  const foregroundApp = useActiveForegroundApp()
  const trayForegroundApp = foregroundApp?.packageName === closingPackageName ? null : foregroundApp
  const overlayApp = useForegroundApp()
  const revealedPackageName = useMiniappPresentationStore((s) => s.revealedPackageName)
  const frozen =
    !!overlayApp && revealedPackageName !== overlayApp.packageName && closingPackageName !== overlayApp.packageName
  const [sorted, setSorted] = useState<ClientApp[]>([])
  const shown = useRef<ClientApp[]>([])

  useEffect(() => {
    if (frozen) return
    let cancelled = false
    const list = trayForegroundApp ? [...backgroundApps, trayForegroundApp] : [...backgroundApps]
    sortAppsByLastOpenTime(list).then((result) => {
      if (!cancelled) setSorted(result)
    })
    return () => {
      cancelled = true
    }
  }, [backgroundApps, trayForegroundApp, frozen])

  const live = sorted.filter(
    (app) =>
      app.packageName !== closingPackageName &&
      (backgroundApps.some((active) => active.packageName === app.packageName) ||
        trayForegroundApp?.packageName === app.packageName),
  )
  useLayoutEffect(() => {
    if (!frozen) shown.current = live
  })
  return frozen ? shown.current : live
}

/**
 * The running miniapps as a small stack at the end of Home's search bar: the latest in front at the bar's end, older
 * ones behind it to its left. Tapping it opens the app switcher. With nothing running there is no stack.
 */
export function RunningStack() {
  const {theme} = useAppTheme()
  const apps = useRunningApps()
  if (apps.length === 0) return null
  // The search bar's own colour (HomeSearchBar), so each ring reads as a gap in the bar.
  const bar = theme.isDark ? RAISED_DARK : theme.colors.background
  // Oldest first, so the latest is last: at the bar's end and in front.
  const stack = apps.slice(-SHOWN)
  const hidden = apps.length - stack.length
  const open = () => {
    appSwitcherProgress.value = withSpring(1, {damping: 20, stiffness: 1000, overshootClamping: true})
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={translate("appSwitcher:open")}
      accessibilityValue={{text: translate("home:appsCount", {count: apps.length})}}
      testID="home.runningApps.open"
      hitSlop={{top: 12, bottom: 12, left: 8, right: 8}}
      onPress={open}
      className="flex-row items-center pl-2"
      style={({pressed}) => ({opacity: pressed ? 0.7 : 1})}>
      {stack.map((app, index) => (
        // Each icon sits on a solid squircle of the bar's colour, a ring wider than itself. A border alone was hollow:
        // the squircle icon doesn't fill a rounded border's corners, so the icon behind showed through them.
        <Ring key={app.packageName} color={bar} index={index}>
          <AppIcon app={app} style={{width: ICON, height: ICON, borderRadius: ICON_RADIUS}} disableLoader />
        </Ring>
      ))}
      {hidden > 0 && (
        // More apps are open than the stack shows: a grey tile the icons' size says how many, so the stack reads as
        // something to open.
        <Ring color={bar} index={SHOWN} testID="home.runningApps.more">
          <SquircleView
            cornerSmoothing={100}
            preserveSmoothing={true}
            style={{
              width: ICON,
              height: ICON,
              borderRadius: ICON_RADIUS,
              backgroundColor: theme.colors.border,
              alignItems: "center",
              justifyContent: "center",
            }}>
            <Text
              className="font-semibold"
              style={{
                fontSize: 12.5,
                // Dark grey on the light grey tile (#555 on #e5e5e5), light grey on the dark one.
                color: theme.colors.secondary_foreground,
                opacity: 0.66,
                fontVariant: ["tabular-nums"],
              }}
              text={`+${hidden}`}
            />
          </SquircleView>
        </Ring>
      )}
    </Pressable>
  )
}

/** One place in the stack: what it holds on a squircle of the bar's colour, overlapping the place before it. */
function Ring({color, index, testID, children}: {color: string; index: number; testID?: string; children: ReactNode}) {
  return (
    <SquircleView
      testID={testID}
      cornerSmoothing={100}
      preserveSmoothing={true}
      style={{
        width: ICON + 2 * RING,
        height: ICON + 2 * RING,
        borderRadius: ICON_RADIUS + RING,
        marginLeft: index === 0 ? 0 : -OVERLAP,
        zIndex: index,
        backgroundColor: color,
        alignItems: "center",
        justifyContent: "center",
      }}>
      {children}
    </SquircleView>
  )
}
