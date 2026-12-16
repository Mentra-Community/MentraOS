import {useCallback, useEffect, useMemo, useRef, useState, type ComponentRef} from "react"
import {BackHandler, LayoutChangeEvent, PixelRatio, Pressable, View, useWindowDimensions} from "react-native"
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated"
import {warmCachedRemoteImageSources} from "@/hooks/useCachedRemoteImageSource"

import {Icon, Text} from "@/components/ignite"
import {settingsPackageName, SYSTEM_APPS} from "@/constants/miniapps"
import {homeCandidates, pickHomeApps, useHomeAppsStore} from "@/components/home/homeApps"
import {homeGridColumns} from "@/components/home/homeGridColumns"
import AppIcon from "@/components/home/AppIcon"
import {SquircleView} from "expo-squircle-view"
import {useAppTheme} from "@/contexts/ThemeContext"
import {
  DUMMY_APPLET,
  HardwareType,
  getAppsOrder,
  saveAppsOrder,
  sortAppsByPackageNamePriority,
  engine,
  type ClientApp,
  type OrderMap,
  useSetForeground,
  useStart,
  useStop,
  getLastOpenTime,
  isDevelopmentApp,
} from "@mentra/engine"

import {hasAssignmentReason} from "@mentra/engine-host-internal"

import {isOfflineHosted} from "@/components/miniapp/offlineHostedPackages"
import {isPendingDefaultApp, useForegroundApps, usePendingDefaultPackages} from "@/hooks/useAppsExtras"
import {uninstallAppUI} from "@/utils/uninstallAppUI"
import {blockUpdatingMiniapp} from "@/utils/miniappUpdatingAlert"
import {startMiniappOpenWait} from "@/stores/miniappOpenWait"
import {askPermissionsUI, checkPermissionsUI} from "@/utils/PermissionsUtils"
import {useNavigationStore} from "@/stores/navigation"
import {type MiniappOpeningAnimation, setMiniappOpeningAnimation} from "@/stores/miniappLaunch"
import {afterMiniappZoom, miniappIconRect, registerMiniappIcon, setMiniappZoomOrigin} from "@/stores/miniappZoom"
import {translate} from "@/i18n"
import {showAlert} from "@/contexts/ModalContext"
import {DraggableMasonryList} from "react-native-draggable-masonry"

/** Fills its parent, as StyleSheet.absoluteFill did. */
const FILL = {position: "absolute", top: 0, right: 0, bottom: 0, left: 0} as const
/** One device pixel. */
const HAIRLINE = 1 / PixelRatio.get()

const POPOVER_WIDTH = 164
const ROW_HEIGHT = 38
const SCREEN_PADDING = 4 * 12
const PLACEHOLDER_COUNT = 20
const PRIMARY_HOME_SLOT_COUNT = PLACEHOLDER_COUNT
// Fixed height the masonry grid forces on every item. The skeleton uses the SAME
// value per cell so its rows line up exactly with the grid rows — this is the one
// source of truth for both (see gridData and PlaceholderGrid).
const GRID_ITEM_HEIGHT = 110
const HOME_ITEM_HEIGHT = 81
/** A Home tile's icon. */
export const HOME_ICON_SIZE = 49
/** A miniapp's name as Home shows it: without Mentra's own name in front ("Mentra Call" is "Call"). */
export const homeAppName = (name: string): string => name.replace(/^Mentra\s+(?=\S)/, "")

/**
 * Whether Home's menu offers Uninstall for an app: not for a first-party app the Mentra App keeps (`SYSTEM_APPS`), but
 * always for a dev or local copy (`<pkg>@dev`, `<pkg>@local`), even one whose package is first-party: it is the
 * developer's own build, installed beside the release.
 */
export function uninstallableFromHome(appId: string): boolean {
  return isDevelopmentApp(appId) || !SYSTEM_APPS.includes(appId)
}
/** The soft glow under a tile's name. */
const LABEL_SHADOW = {
  textShadowColor: "rgba(0,0,0,0.08)",
  textShadowOffset: {width: 0, height: 0},
  textShadowRadius: 30,
} as const
// Rows of the placeholder grid × item height. Used as a minHeight so the
// absolutely-filled skeleton cover lays out correctly before the grid underneath
// has measured.
const skeletonMinHeight = (columns: number) => Math.ceil(PLACEHOLDER_COUNT / columns) * GRID_ITEM_HEIGHT

type MasonryAppItem = ClientApp & {id: string; height: number}

export interface PopoverAction {
  label: string
  icon: string
  iconSize?: number
  onPress: () => void
}

export interface PopoverPosition {
  x: number
  y: number
  screenX: number
  screenY: number
  /** The held tile's width, where it was measured. */
  width?: number
}

async function showCompatibilityAlert(app: ClientApp): Promise<boolean> {
  if (app.compatibility?.isCompatible !== false) {
    return false
  }

  const missingTypes = app.compatibility.missingRequired?.map((req) => req.type) ?? []
  if (missingTypes.includes(HardwareType.EXIST)) {
    await showAlert({
      title: translate("home:glassesRequired"),
      buttons: [{text: translate("common:ok")}],
      message: translate("home:glassesRequiredMessage", {app: app.name}),
    })
    return true
  }

  const missingHardware =
    missingTypes
      .filter((type) => type !== HardwareType.EXIST)
      .map((type) => type.toLowerCase())
      .join(", ") || translate("home:requiredFeatures")

  await showAlert({
    title: translate("home:hardwareIncompatible"),
    // A notice with nothing to decide: marked cancel, so back, a swipe or a tap outside closes it too.
    buttons: [{text: translate("common:ok"), style: "cancel"}],
    message: translate("home:hardwareIncompatibleMessage", {app: app.name, missing: missingHardware}),
  })
  return true
}

export const AppPopover: React.FC<{
  visible: boolean
  position: PopoverPosition
  actions: PopoverAction[]
  onClose: () => void
  /** Home's menu opens under its tile, whose height this is: there is always room under Home's two rows. */
  under?: number
  /** Laid out over the whole window instead of inside the grid: Home shows it above its blurred page. */
  inWindow?: boolean
}> = ({visible, position, actions, onClose, under, inWindow}) => {
  const {theme} = useAppTheme()
  const {width: screenWidth, height: screenHeight} = useWindowDimensions()

  // Android's back button closes the menu.
  useEffect(() => {
    if (!visible) return
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      onClose()
      return true
    })
    return () => back.remove()
  }, [visible, onClose])

  if (!visible) return null
  // White, like the search bar, lifted off the blurred page by its shadow.
  const menuColor = theme.isDark ? "#2C2D31" : "#FFFFFF"

  // const popoverHeight = actions.length * 44 + 16
  let left = (inWindow ? position.screenX : position.x) - POPOVER_WIDTH / 4
  let top = (inWindow ? position.screenY : position.y) + (under ?? 120)
  let xOffset = 0
  // let left = position.x - POPOVER_WIDTH / 2
  // let top = position.y
  // if (left < SCREEN_PADDING) left = SCREEN_PADDING
  if (left + POPOVER_WIDTH > screenWidth - SCREEN_PADDING) {
    let target = screenWidth - SCREEN_PADDING - POPOVER_WIDTH
    xOffset = target - left
  }
  left += xOffset

  // In the grid, 0 is the grid's own edge; over the window the menu keeps the page's margin.
  const minLeft = inWindow ? SCREEN_PADDING / 2 : 0
  if (left < minLeft) {
    xOffset = minLeft - left
    left = minLeft
  }

  let showAbove = false

  if (under === undefined && position.screenY > screenHeight / 2) {
    showAbove = true
  }

  // todo: find out the actual height of the popover via a ref:
  let popoverHeight = actions.length * ROW_HEIGHT
  popoverHeight += 0
  if (showAbove) {
    top = position.y - popoverHeight - 20
  }

  const popoverContent = (
    <View>
      {actions.map((action, index) => (
        <View key={action.label}>
          <Pressable
            className="flex-row items-center justify-between pl-3.5 pr-3 active:bg-foreground/10"
            style={{height: ROW_HEIGHT}}
            onPress={() => {
              onClose()
              action.onPress()
            }}>
            <Text className="text-[14px] leading-[18px] text-foreground" text={action.label} />
            <View className="w-5 items-center justify-center">
              <Icon
                name={action.icon as any}
                size={action.iconSize ? action.iconSize - 3 : 17}
                color={theme.colors.foreground}
              />
            </View>
          </Pressable>
          {index < actions.length - 1 && (
            <View style={{height: HAIRLINE, backgroundColor: theme.isDark ? "#FFFFFF2E" : "#00000026"}} />
          )}
        </View>
      ))}
    </View>
  )

  // On Home the menu's layer reaches past the grid it belongs to, over the whole screen, so a tap anywhere closes it.
  const reach = under === undefined || inWindow ? 0 : Math.max(screenWidth, screenHeight)
  left += reach
  top += reach

  return (
    <View
      style={{position: "absolute", left: -reach, right: -reach, top: -reach, bottom: -reach}}
      pointerEvents="box-none">
      <Pressable style={FILL} onPress={onClose} accessibilityLabel={translate("common:close")}>
        <View
          className="absolute"
          style={{
            left: left,
            top: top,
            width: POPOVER_WIDTH,
          }}>
          <View
            className="rounded-xl overflow-hidden"
            style={{
              backgroundColor: menuColor,
              shadowColor: "#000",
              shadowOpacity: 0.18,
              shadowRadius: 16,
              shadowOffset: {width: 0, height: 6},
              elevation: 12,
            }}>
            {popoverContent}
          </View>
        </View>
      </Pressable>
    </View>
  )
}

// `asCover` renders the skeleton for the absolutely-positioned cover in the gated
// path: it drops the top margin (the cover sits inside an already-mt-3 container,
// so its own mt-3 would push it 12px below the grid rows it's covering).
// `count` is how many skeleton cells to draw — pass the real gridData length so
// the skeleton matches the grid it's covering cell-for-cell.
const PlaceholderGrid: React.FC<{asCover?: boolean; count?: number; pulse?: boolean}> = ({
  asCover = false,
  count = PLACEHOLDER_COUNT,
  pulse: pulseEnabled = true,
}) => {
  const columns = homeGridColumns(useWindowDimensions().width)
  const pulse = useSharedValue(0.4)

  useEffect(() => {
    if (!pulseEnabled) {
      // A paused skeleton must not keep an infinite reanimated loop alive: each
      // loop tick commits new props through Fabric, so an off-screen skeleton
      // (e.g. inside the closed all-apps sheet) forces the whole app to re-render
      // at 60fps indefinitely.
      cancelAnimation(pulse)
      pulse.value = 0.4
      return
    }
    pulse.value = withRepeat(withTiming(1, {duration: 800, easing: Easing.inOut(Easing.ease)}), -1, true)
    return () => cancelAnimation(pulse)
  }, [pulse, pulseEnabled])

  const animatedStyle = useAnimatedStyle(() => ({opacity: pulse.value}))

  return (
    <Animated.View className={`flex-1 ${asCover ? "" : "mt-3"}`} style={animatedStyle}>
      <View className="flex-row flex-wrap">
        {Array.from({length: count}).map((_, i) => (
          // Fixed GRID_ITEM_HEIGHT per cell + the SAME inner layout classes as the
          // real grid item (renderItem: "flex-1 items-center justify-center pt-3")
          // so skeleton rows line up exactly with the grid rows. The masonry forces
          // every item to this height; natural content height drifts row-by-row.
          <View key={i} style={{width: `${100 / columns}%`, height: GRID_ITEM_HEIGHT}}>
            <View className="flex-1 items-center justify-center pt-3">
              <View className="w-16 h-16 rounded-2xl bg-foreground/10" />
              <View className="w-full h-9 my-1 items-center justify-start">
                <View className="w-12 h-3 mt-1 rounded bg-foreground/10" />
              </View>
            </View>
          </View>
        ))}
      </View>
    </Animated.View>
  )
}

/** A long-press menu as the screen that draws it needs it. */
export interface HomeMenu {
  /** The held miniapp, for the screen to keep sharp above its blur. */
  app: ClientApp | null
  position: PopoverPosition
  actions: PopoverAction[]
  under: number
  onClose: () => void
}

interface AppsGridProps {
  showAllApps?: boolean
  onOpenApp?: (app: ClientApp) => void
  onAddToHome?: (app: ClientApp) => void
  homePackageNames?: readonly string[]
  onHomeAppsChange?: (packageNames: string[]) => void
  searchQuery?: string
  showPlaceholders?: boolean
  /**
   * Hold the skeleton up until every remote icon has been prefetched, then
   * reveal the whole grid at once (no blank gap, no per-icon stagger). Opt-in
   * because it trades a slightly later first paint for a cleaner reveal — used
   * by the all-apps sheet. The home grid leaves this off to paint immediately.
   */
  gateOnIconsReady?: boolean
  /**
   * Animate the placeholder skeleton's pulse. Pass false while the skeleton is
   * mounted but not visible (the closed all-apps sheet keeps one mounted) — an
   * infinite reanimated loop commits every frame and pins the render pipeline
   * at 60fps even though nothing on screen changes.
   */
  skeletonPulse?: boolean
  /** Given the long-press menu to show, or null, by a screen that draws it itself (Home, over its blurred page). */
  onMenu?: (menu: HomeMenu | null) => void
  /** Home's last tile, More, was pressed: show every miniapp. */
  onMore?: () => void
}

// The More tile's 3×3 dots, as fractions of the tile's width: each dot's diameter, and the centre-to-centre spacing.
const MORE_DOT_SIZE_RATIO = 0.1
const MORE_DOT_SPACING_RATIO = 0.177
const MORE_DOT_SIZE = HOME_ICON_SIZE * MORE_DOT_SIZE_RATIO
const MORE_DOT_GAP = HOME_ICON_SIZE * (MORE_DOT_SPACING_RATIO - MORE_DOT_SIZE_RATIO)

/**
 * Home's last tile: a grey squircle the size and shape of an app icon, with a 3×3 grid of dots, that lists every
 * miniapp. It reads as a button rather than a miniapp, and presses like the tiles beside it.
 */
function MoreTile({onPress}: {onPress?: () => void}) {
  const {theme} = useAppTheme()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={translate("home:more")}
      testID="home.apps.more"
      className="flex-1 items-center justify-start pt-2"
      onPress={onPress}
      style={({pressed}) => ({opacity: pressed ? 0.7 : 1})}>
      {/* Same squircle as AppIcon: its default corner radius and smoothing, at Home's icon size. */}
      <SquircleView
        cornerSmoothing={100}
        preserveSmoothing={true}
        style={{
          width: HOME_ICON_SIZE,
          height: HOME_ICON_SIZE,
          borderRadius: theme.spacing.s3,
          backgroundColor: theme.colors.primary_foreground,
          alignItems: "center",
          justifyContent: "center",
          gap: MORE_DOT_GAP,
        }}>
        {[0, 1, 2].map((row) => (
          <View key={row} className="flex-row" style={{gap: MORE_DOT_GAP}}>
            {[0, 1, 2].map((dot) => (
              <View
                key={dot}
                className="bg-muted-foreground"
                style={{width: MORE_DOT_SIZE, height: MORE_DOT_SIZE, borderRadius: MORE_DOT_SIZE / 2}}
              />
            ))}
          </View>
        ))}
      </SquircleView>
      <View className="w-full items-center justify-start h-6 mt-0.5">
        <Text
          className="text-center mt-1 shrink text-muted-foreground text-[11px]"
          style={LABEL_SHADOW}
          numberOfLines={1}
          tx="home:more"
        />
      </View>
    </Pressable>
  )
}

export function AppsGrid({
  showAllApps = false,
  onOpenApp,
  onAddToHome,
  homePackageNames = [],
  onHomeAppsChange,
  searchQuery,
  showPlaceholders = false,
  gateOnIconsReady = false,
  skeletonPulse = true,
  onMenu,
  onMore,
}: AppsGridProps) {
  const {theme} = useAppTheme()
  const columns = homeGridColumns(useWindowDimensions().width)

  const startApplet = useStart()
  const stopApplet = useStop()
  const setForeground = useSetForeground()
  const apps = useForegroundApps()
  const pendingPackages = usePendingDefaultPackages()

  const savedHomeApps = useHomeAppsStore((state) => state.saved)
  const keepHomeApps = useHomeAppsStore((state) => state.keep)
  const homeApps = useMemo(() => {
    return pickHomeApps(savedHomeApps, homeCandidates(apps), getLastOpenTime)
  }, [apps, savedHomeApps])
  useEffect(() => {
    // An empty list is the miniapps not having loaded yet, not a phone without any.
    if (!showAllApps && homeApps.seen.length > 0) keepHomeApps(homeApps)
  }, [homeApps, keepHomeApps, showAllApps])

  const [orderMap, setOrderMap] = useState<OrderMap>(() => {
    const saved = getAppsOrder()
    return saved.is_ok() && typeof saved.value === "object" && saved.value !== null ? saved.value : {}
  })
  const [popoverVisible, setPopoverVisible] = useState(false)
  const [popoverPosition, setPopoverPosition] = useState<PopoverPosition>({x: 0, y: 0, screenX: 0, screenY: 0})
  const [selectedApp, setSelectedApp] = useState<ClientApp | null>(null)
  const {push} = useNavigationStore.getState()

  const containerRef = useRef<ComponentRef<typeof View>>(null)
  const isMovingRef = useRef(false)
  const draggingIndexRef = useRef(0)

  useEffect(() => {
    const result = getAppsOrder()
    if (result.is_ok()) {
      setOrderMap((current) => {
        const currentKeys = Object.keys(current)
        const nextKeys = Object.keys(result.value)
        if (currentKeys.length !== nextKeys.length) {
          return result.value
        }
        for (const key of nextKeys) {
          if (current[key] !== result.value[key]) {
            return result.value
          }
        }
        return current
      })
    }
  }, [apps])

  // gridData was previously a `useMemo` that MUTATED `orderMap` (React state)
  // during its computation — adding dummy `@emptyN` keys, deleting keys when
  // unpositioned real apps stole their slots, etc. Mutating state inside a
  // memo violates the pure-derivation contract: React assumes useMemo
  // produces the same output for the same deps, but a mutating memo
  // observes/changes its own input. In practice it caused unstable renders
  // and made the home screen jitter on Android because every refresh that
  // re-ran the memo perturbed `orderMap` and triggered downstream re-renders.
  //
  // Fix: work on a *local* copy inside the memo. After the memo returns,
  // a useEffect commits the new orderMap via setOrderMap only when it
  // actually changes. Same semantics, no mutation of React state during render.
  const {gridData, nextOrderMap} = useMemo(() => {
    let filteredApps = apps.filter((app) => {
      if (showAllApps) {
        return true
      }
      if (app.hidden) {
        return false
      }
      return true
    })

    // Apply search filter if searchQuery exists
    if (searchQuery && searchQuery.trim() !== "") {
      const query = searchQuery.toLowerCase().trim()
      filteredApps = filteredApps.filter(
        (app) => app.name?.toLowerCase().includes(query) || app.packageName?.toLowerCase().includes(query),
      )
    }

    if (!showAllApps) {
      // Home shows the miniapps it picked (homeApps.ts), then Settings; More comes after them (see MoreTile).
      const byName = new Map(filteredApps.map((app) => [app.packageName, app]))
      const home = [...homeApps.shown, settingsPackageName].flatMap((name) => byName.get(name) ?? [])
      return {
        gridData: home.map((app) => ({...app, id: app.packageName, height: HOME_ITEM_HEIGHT})),
        nextOrderMap: orderMap,
      }
    }

    // Local working copy — never mutate state during memo.
    const workingOrderMap: OrderMap = {...orderMap}

    // add dummy apps so we can place apps anywhere in the grid:
    const totalItems = filteredApps.length
    const remainder = totalItems % columns
    const MIN_APPS = 20
    let emptySlots = columns - remainder
    if (remainder == 0) {
      emptySlots = 0
    }
    while (emptySlots + totalItems < MIN_APPS) {
      emptySlots += columns
    }
    if (emptySlots < columns) {
      emptySlots += columns
    }

    // Fill gaps in workingOrderMap with dummy apps
    if (!showAllApps) {
      const orderedPackages = new Set(
        filteredApps.filter((app) => workingOrderMap[app.packageName] !== undefined).map((app) => app.packageName),
      )
      const usedIndices = new Set<number>()
      orderedPackages.forEach((pkg) => usedIndices.add(workingOrderMap[pkg]))

      if (usedIndices.size > 0) {
        const highestRealIndex = Math.max(...usedIndices)
        let maxIndex = filteredApps.length + emptySlots
        for (let i = 0; i <= highestRealIndex; i++) {
          if (!usedIndices.has(i)) {
            filteredApps.push({...DUMMY_APPLET, packageName: `@empty${i}`})
            workingOrderMap[`@empty${i}`] = i
            emptySlots -= 1
            maxIndex = filteredApps.length + emptySlots
          }
        }

        // add the remaining dummy apps:
        for (let i = highestRealIndex + 1; i <= maxIndex - 1; i++) {
          filteredApps.push({...DUMMY_APPLET, packageName: `@empty${i}`})
          workingOrderMap[`@empty${i}`] = i
          emptySlots -= 1
        }
      }
    }

    if (showAllApps) {
      emptySlots = Math.min(emptySlots, columns * 2)
      for (let i = 0; i < emptySlots; i++) {
        let index = filteredApps.length + i + 100
        filteredApps.push({...DUMMY_APPLET, packageName: `@empty${index}`})
        workingOrderMap[`@empty${index}`] = index
      }
    }

    // Assign unpositioned real apps to the first available empty slots
    const unpositioned = filteredApps.filter(
      (app) => !app.packageName.startsWith("@empty") && workingOrderMap[app.packageName] === undefined,
    )
    if (unpositioned.length > 0) {
      const dummySlots = filteredApps
        .filter((app) => app.packageName.startsWith("@empty") && workingOrderMap[app.packageName] !== undefined)
        .sort((a, b) => workingOrderMap[a.packageName] - workingOrderMap[b.packageName])

      for (const app of unpositioned) {
        const dummy = dummySlots.shift()
        if (dummy) {
          workingOrderMap[app.packageName] = workingOrderMap[dummy.packageName]
          delete workingOrderMap[dummy.packageName]
          const idx = filteredApps.indexOf(dummy)
          if (idx !== -1) filteredApps.splice(idx, 1)
        }
      }
    }

    filteredApps.sort((a, b) => {
      const aIndex = workingOrderMap[a.packageName]
      const bIndex = workingOrderMap[b.packageName]
      if (aIndex === undefined && bIndex === undefined) {
        return sortAppsByPackageNamePriority(a, b)
      }
      if (aIndex === undefined) return 1
      if (bIndex === undefined) return -1
      return aIndex - bIndex
    })

    if (showAllApps) {
      filteredApps.sort(sortAppsByPackageNamePriority)
    }

    const data: MasonryAppItem[] = filteredApps.map((app) => ({
      ...app,
      id: app.packageName,
      height: GRID_ITEM_HEIGHT,
    }))

    return {gridData: data, nextOrderMap: workingOrderMap}
  }, [apps, orderMap, showAllApps, searchQuery, homeApps, columns])

  // Commit the updated orderMap to state only when it actually differs from
  // the current one. Equality is shallow (key set + numeric values), which
  // matches how the memo above uses it. Without this guard we'd cause an
  // infinite render loop: setOrderMap → orderMap dep changes → memo re-runs
  // → potentially produces same nextOrderMap → setOrderMap called again.
  useEffect(() => {
    const prevKeys = Object.keys(orderMap)
    const nextKeys = Object.keys(nextOrderMap)
    if (prevKeys.length !== nextKeys.length) {
      setOrderMap(nextOrderMap)
      return
    }
    for (const k of nextKeys) {
      if (orderMap[k] !== nextOrderMap[k]) {
        setOrderMap(nextOrderMap)
        return
      }
    }
  }, [nextOrderMap, orderMap])

  const visibleGridData = useMemo(
    () => (showAllApps && showPlaceholders ? gridData.slice(0, PRIMARY_HOME_SLOT_COUNT) : gridData),
    [gridData, showAllApps, showPlaceholders],
  )

  useEffect(() => {
    if (showAllApps || !onHomeAppsChange) return
    // Share the rendered Home slots so the drawer also accounts for overflow,
    // empty slots, and apps that have not yet been assigned a saved position.
    onHomeAppsChange(
      visibleGridData.filter((app) => !app.packageName.startsWith("@empty")).map((app) => app.packageName),
    )
  }, [onHomeAppsChange, showAllApps, visibleGridData])

  // The remote icon URLs we need decoded before revealing the grid. Dummy
  // (@empty) slots, apps that render a React iconComponent, and non-remote
  // sources don't participate — they have nothing to fetch.
  const remoteIconUrls = useMemo(() => {
    const urls = new Set<string>()
    for (const app of visibleGridData) {
      if (app.packageName.startsWith("@empty")) continue
      if (app.iconComponent) continue
      const url = app.logoUrl
      if (typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://"))) {
        urls.add(url)
      }
    }
    return Array.from(urls)
  }, [visibleGridData])

  // How many skeleton cells to draw: the real (non-dummy) apps, so skeleton boxes
  // only sit where actual icons will land — not over the grid's blank @empty
  // padding cells. Cheap: same array we already build.
  const skeletonCount = useMemo(
    () => visibleGridData.filter((app) => !app.packageName.startsWith("@empty")).length,
    [visibleGridData],
  )

  // Gate the FIRST grid reveal behind a single "all icons ready" flag so we go
  // straight from skeleton → fully-populated grid. Without this the placeholder
  // unmounts the moment the sheet opens (showPlaceholders flips), leaving a blank
  // frame while each AppIcon resolves its cache path independently and fades in at
  // staggered times. We prefetch every remote icon up front and only reveal once
  // they've all settled (resolved or failed), so they all appear at once.
  //
  // This only gates the initial reveal — once revealed we stay revealed, so
  // typing in search or reordering never drops the grid back to the skeleton.
  const [iconsReady, setIconsReady] = useState(!gateOnIconsReady)
  const iconUrlsKey = remoteIconUrls.join("\n")

  useEffect(() => {
    if (!gateOnIconsReady || iconsReady) return
    if (showPlaceholders) return
    if (remoteIconUrls.length === 0) {
      setIconsReady(true)
      return
    }
    let cancelled = false
    // Warm the SAME resolved-path cache the icons read (useCachedRemoteImageSource),
    // not just expo-image's internal cache. Once warmed, every AppIcon resolves
    // its file:// path synchronously on first render — no post-mount async path
    // swap, so they paint together the instant the grid mounts.
    warmCachedRemoteImageSources(remoteIconUrls).then(() => {
      if (!cancelled) setIconsReady(true)
    })
    // Safety valve: never let a hung prefetch trap the grid behind the skeleton.
    // Reveal after a max wait regardless; any not-yet-cached icon just fades in
    // on its own (the rare slow case), which still beats a permanent skeleton.
    const fallback = setTimeout(() => {
      if (!cancelled) setIconsReady(true)
    }, 3000)
    return () => {
      cancelled = true
      clearTimeout(fallback)
    }
    // iconUrlsKey captures the URL set; remoteIconUrls identity changes every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [iconUrlsKey, iconsReady, gateOnIconsReady, showPlaceholders])

  // The masonry list renders empty until it measures its own width via onLayout
  // (item positions depend on containerWidth, which starts at 0), then needs a
  // frame to paint. So "grid mounted" != "grid visible" — revealing on mount alone
  // flashes an empty grid. The gated path below mounts the grid (so it measures)
  // under a skeleton cover, and only drops the cover once the grid has measured a
  // real height AND every icon's local path is warmed.
  //
  // Ready to reveal once the sheet is open and every icon's local path is warmed.
  const readyToReveal = !showPlaceholders && iconsReady
  const [gridPainted, setGridPainted] = useState(false)
  // Cover with the skeleton until we're ready AND the grid has actually measured
  // + painted. Before readyToReveal we always cover (even though the grid is
  // mounted underneath, measuring early).
  const skeletonOverlayVisible = gateOnIconsReady && !(readyToReveal && gridPainted)

  // Last measured height of the grid wrapper. The masonry mounts (and may fire
  // onLayout) while the sheet is still closed, so onLayout alone can't be the
  // trigger — by the time readyToReveal flips, the height won't change again and
  // no new onLayout fires. We record the height and reveal off whichever happens
  // last (layout or readiness).
  const gridWrapperHeightRef = useRef(0)

  const revealIfReady = useCallback(() => {
    if (!gateOnIconsReady) return
    if (readyToReveal && gridWrapperHeightRef.current > 1) {
      requestAnimationFrame(() => setGridPainted(true))
    }
  }, [gateOnIconsReady, readyToReveal])

  // Reset the painted flag whenever we leave the ready state, so a re-open
  // (sheet closed → opened again) re-covers until the grid re-measures.
  useEffect(() => {
    if (!readyToReveal) {
      setGridPainted(false)
    } else {
      // Readiness may flip AFTER the grid already measured — reveal now.
      revealIfReady()
    }
  }, [readyToReveal, revealIfReady])

  const handleGridWrapperLayout = useCallback(
    (e: LayoutChangeEvent) => {
      gridWrapperHeightRef.current = e.nativeEvent.layout.height
      revealIfReady()
    },
    [revealIfReady],
  )

  const dismissPopover = useCallback(() => {
    setPopoverVisible(false)
    setSelectedApp(null)
  }, [])

  const liveSelectedApp = useMemo(
    () => apps.find((a) => a.packageName === selectedApp?.packageName) ?? selectedApp,
    [apps, selectedApp],
  )

  const openApp = useCallback(
    async (app: ClientApp) => {
      // An updating miniapp explains itself instead of opening or queueing a launch.
      if (blockUpdatingMiniapp(app.packageName)) return
      if (app.compatibility?.isCompatible === false) {
        await showCompatibilityAlert(app)
        return
      }

      const usesOverlay = isOfflineHosted(app.packageName) || app.local
      let opened = false
      const openOverlay = () => {
        opened = true
        if (!engine.miniapps.list().some((a) => a.packageName === app.packageName && a.foregrounded)) {
          setMiniappOpeningAnimation(app.packageName, "zoom")
        }
        void setForeground(app.packageName)
        onOpenApp?.(app)
      }
      const dismissFailedOpen = () => {
        if (opened && engine.miniapps.list().some((a) => a.packageName === app.packageName && a.foregrounded)) {
          engine.miniapps.clearForeground()
        }
      }

      try {
        if (app.running && usesOverlay) {
          openOverlay()
          return
        }

        // Start the zoom as soon as launch is accepted, before any bundle or runtime work.
        const started =
          app.running ||
          (await startApplet(app, {
            skipNavigation: true,
            onAccepted: usesOverlay
              ? () => {
                  openOverlay()
                  // Running-state updates and runtime startup wait for the zoom: their commits would cost its frames.
                  return afterMiniappZoom()
                }
              : undefined,
          }))
        if (!started) {
          dismissFailedOpen()
          return
        }

        if (!usesOverlay) {
          if (app.offlineRoute) push(app.offlineRoute, {transition: "fade"})
          onOpenApp?.(app)
        }
      } catch (error) {
        dismissFailedOpen()
        console.warn(`Failed to open miniapp ${app.packageName}:`, error)
      }
    },
    [onOpenApp, push, setForeground, startApplet, showAllApps],
  )

  const placeAppOnHome = useCallback(
    (app: ClientApp) => {
      const packageName = app.packageName
      engine.miniapps.setHiddenStatus(packageName, false)

      // Never fall back to this grid's own orderMap: All Apps lays out its
      // items in drawer-only coordinates (100+), and saving those as the Home
      // layout pushed every Home app past the visible slots. Without a saved
      // layout, Home renders its apps contiguously in homePackageNames order.
      const latestOrder = getAppsOrder()
      const currentOrder: OrderMap = latestOrder.is_ok()
        ? latestOrder.value
        : Object.fromEntries(homePackageNames.map((pkg, index) => [pkg, index]))
      const nextOrder: OrderMap = {...currentOrder}
      delete nextOrder[packageName]

      const emptySlot = Object.entries(nextOrder)
        .filter(([pkg, index]) => pkg.startsWith("@empty") && index < PRIMARY_HOME_SLOT_COUNT)
        .sort(([, a], [, b]) => a - b)[0]
      const usedIndices = new Set(Object.values(nextOrder))
      const freeIndex = Array.from({length: PRIMARY_HOME_SLOT_COUNT}, (_, index) => index).find(
        (index) => !usedIndices.has(index),
      )

      if (emptySlot) {
        const [emptyPackageName, emptyIndex] = emptySlot
        delete nextOrder[emptyPackageName]
        nextOrder[packageName] = emptyIndex
      } else if (freeIndex !== undefined) {
        nextOrder[packageName] = freeIndex
      } else {
        for (const [pkg, index] of Object.entries(nextOrder)) {
          nextOrder[pkg] = index + 1
        }
        nextOrder[packageName] = 0
      }

      setOrderMap(nextOrder)
      saveAppsOrder(nextOrder)
      onAddToHome?.(app)
    },
    [onAddToHome, homePackageNames],
  )

  const popoverActions: PopoverAction[] = useMemo(
    () =>
      [
        !liveSelectedApp?.running && {
          label: translate("appInfo:start"),
          icon: "play",
          onPress: () => {
            if (liveSelectedApp) {
              void openApp(liveSelectedApp)
            }
          },
        },
        liveSelectedApp?.running && {
          label: translate("appInfo:stop"),
          icon: "square",
          iconSize: 18,
          onPress: () => {
            if (liveSelectedApp) {
              stopApplet(liveSelectedApp.packageName)
            }
          },
        },
        !SYSTEM_APPS.includes(liveSelectedApp?.packageName || "") && {
          label: translate("appInfo:settings"),
          icon: "info",
          onPress: () => {
            push("/applet/settings", {
              packageName: liveSelectedApp?.packageName,
              appName: liveSelectedApp?.name,
            })
          },
        },
        showAllApps &&
          liveSelectedApp &&
          !homePackageNames.includes(liveSelectedApp.packageName) && {
            label: translate("appInfo:addToHome"),
            icon: "plus",
            onPress: () => {
              if (liveSelectedApp) {
                placeAppOnHome(liveSelectedApp)
              }
            },
          },
        // A miniapp a workspace assigned is managed: its menu has no Uninstall (the board's managed menu).
        // Remove above only takes it off Home; the assignment keeps it installed.
        uninstallableFromHome(liveSelectedApp?.packageName || "") &&
          !(liveSelectedApp && hasAssignmentReason(liveSelectedApp.packageName)) && {
            label: translate("appInfo:uninstall"),
            icon: "trash",
            onPress: () => {
              if (liveSelectedApp) {
                uninstallAppUI(liveSelectedApp)
              }
            },
          },
      ].filter(Boolean) as PopoverAction[],
    [liveSelectedApp, openApp, stopApplet, showAllApps, placeAppOnHome, push, homePackageNames],
  )

  // Each tile's icon, which a miniapp's screen zooms out of and back into.
  const iconRefs = useRef<Record<string, ComponentRef<typeof View> | null>>({})
  const iconRadius = theme.spacing.s3

  const handlePressRef = useRef<(app: ClientApp, animation?: MiniappOpeningAnimation) => Promise<void>>(async () => {})
  const handlePress = useCallback(
    async (app: ClientApp, animation?: MiniappOpeningAnimation) => {
      if (app.packageName.includes("@empty")) return // ignore dummy apps
      // Its screen grows from the icon as it is now, before anything else happens.
      if (!animation) {
        setMiniappZoomOrigin(app.packageName, {
          rect: miniappIconRect(iconRefs.current[app.packageName], iconRadius),
        })
      }
      // A default still installing, or a miniapp that is updating, opens behind its splash once it can.
      const updating = engine.miniapps.list().some((a) => a.packageName === app.packageName && a.updating)
      if (updating || isPendingDefaultApp(app.packageName)) {
        // Leave All Apps now, as an open does: its search keyboard must not stay over the splash.
        onOpenApp?.(app)
        startMiniappOpenWait(app, (ready) => handlePressRef.current(ready, "none"))
        return
      }
      if (await showCompatibilityAlert(app)) return

      // Check permissions before foregrounding the overlay.
      const overlayForegrounded = app.local || isOfflineHosted(app.packageName)
      const neededPermissions = await checkPermissionsUI(app)
      if (neededPermissions.length > 0) {
        const result = await askPermissionsUI(app, theme)
        if (result !== 1) return
      }

      if (overlayForegrounded) {
        setMiniappOpeningAnimation(app.packageName, animation ?? "zoom")
        await setForeground(app.packageName)
      }
      await openApp(app)
    },
    [openApp, onOpenApp, setForeground, theme, iconRadius],
  )
  handlePressRef.current = handlePress

  const showPopover = useCallback(
    (key: string) => {
      const app = visibleGridData.find((a) => a.packageName === key)
      // get the index of the app
      // const index = gridData.findIndex((a) => a.packageName === key)
      if (!app?.name) return
      // Nothing to start, stop, set or uninstall before it is installed.
      if (isPendingDefaultApp(app.packageName)) return

      const ref = itemRefs.current[app.packageName]
      setSelectedApp(app)

      // if (ref) {
      //   ref.measureInWindow((x, y, width, height) => {
      //     setPopoverPosition({
      //       x: x + width / 2,
      //       y: y + height + 8,
      //     })
      //     setPopoverVisible(true)
      //   })
      // } else {
      //   const {width} = Dimensions.get("window")
      //   setPopoverPosition({x: width / 2, y: 300})
      //   setPopoverVisible(true)
      // }

      if (!ref) {
        // fallback to 0, 0
        let left = 0
        let top = 0
        setPopoverPosition({x: left, y: top, screenX: left, screenY: 0})
        setPopoverVisible(true)
        return
      }

      ref.measureLayout(
        containerRef.current as any,
        (x, y, _cWidth, _cHeight) => {
          // console.log("x", x, "y", y, "width", width, "height", height)
          ref.measureInWindow((screenX, screenY, width, _height) => {
            setPopoverPosition({x, y, screenX, screenY, width})
            setPopoverVisible(true)
          })
        },
        () => console.warn("measureLayout failed"),
      )
    },
    [visibleGridData],
  )

  const handleDragStart = ({key}: {key: string; fromIndex: number}) => {
    isMovingRef.current = false
    showPopover(key)
  }

  const handleDragChange = ({index}: {key: string; x: number; y: number; index: number}) => {
    if (!isMovingRef.current) {
      isMovingRef.current = true
      draggingIndexRef.current = index
    }

    if (isMovingRef.current && draggingIndexRef.current !== index) {
      dismissPopover()
    }
  }

  const handleDragEnd = ({data}: {data: MasonryAppItem[]}) => {
    isMovingRef.current = false

    // Home saves just the order it shows, packed from the first slot.
    const newOrderMap: OrderMap = {}
    data.forEach((item, index) => {
      newOrderMap[item.packageName] = index
    })
    setOrderMap(newOrderMap)
    saveAppsOrder(newOrderMap)
  }

  const itemRefs = useRef<Record<string, ComponentRef<typeof View> | null>>({})

  const renderItem = useCallback(
    ({item}: {item: MasonryAppItem}) => {
      // Synthetic @empty slots exist only to pad the grid / hold drag positions.
      // Render them as blank spacers: an AppIcon with an empty logoUrl falls back
      // to the first-letter tile, which paints a faint "@" (from "@emptyN") in
      // every unoccupied slot.
      if (item.packageName.startsWith("@empty")) {
        return <View className="flex-1" />
      }
      return (
        <Pressable
          ref={(ref) => {
            itemRefs.current[item.packageName] = ref
          }}
          accessibilityRole="button"
          accessibilityLabel={
            item.updating
              ? translate("home:miniappUpdatingLabel", {app: item.name})
              : pendingPackages.has(item.packageName)
                ? translate("home:miniappInstallingLabel", {app: item.name})
                : item.name
          }
          accessibilityState={{busy: Boolean(item.updating) || pendingPackages.has(item.packageName)}}
          testID={`${showAllApps ? "allApps" : "home"}.miniapp.${item.packageName}`}
          onAccessibilityTap={() => {
            void handlePress(item)
          }}
          accessibilityActions={[{name: "activate"}]}
          onAccessibilityAction={(event) => {
            if (event.nativeEvent.actionName === "activate") void handlePress(item)
          }}
          className={`flex-1 items-center ${showAllApps ? "justify-center pt-3" : "justify-start pt-2"}`}
          onPress={() => {
            // if (showAllApps) {
            //   showPopover(item.packageName)
            //   return
            // }
            handlePress(item)
          }}
          onLongPress={() => showPopover(item.packageName)}
          style={({pressed}) => ({opacity: pressed ? 0.7 : 1})}>
          <View
            collapsable={false}
            ref={(view) => {
              iconRefs.current[item.packageName] = view
              if (!view) return
              const unregister = registerMiniappIcon(item.packageName, {view, radius: iconRadius})
              return () => {
                unregister()
                if (iconRefs.current[item.packageName] === view) iconRefs.current[item.packageName] = null
              }
            }}>
            <AppIcon
              app={item}
              className={showAllApps ? "w-16 h-16" : undefined}
              style={showAllApps ? undefined : {width: HOME_ICON_SIZE, height: HOME_ICON_SIZE}}
              instant
            />
          </View>
          <View className={`w-full items-center justify-start ${showAllApps ? "h-9 my-1" : "h-6 mt-0.5"}`}>
            <Text
              className={`text-center mt-1 shrink ${
                showAllApps ? "text-foreground text-[12px]" : "text-muted-foreground text-[11px]"
              } ${item.compatibility?.isCompatible ? "" : "opacity-15"}`}
              style={LABEL_SHADOW}
              numberOfLines={!showAllApps || item.updating || item.isMiniappDev ? 1 : 2}
              ellipsizeMode="tail"
              text={showAllApps ? item.name : homeAppName(item.name)}
            />
            {/* Home's tiles have room for one line: there the icon's dot says it's a development build or updating. */}
            {showAllApps && item.updating && (
              <Text className="text-muted-foreground text-[10px]" tx="home:miniappUpdating" />
            )}
            {showAllApps && !item.updating && item.isMiniappDev && (
              <Text className="text-muted-foreground text-[10px]" numberOfLines={1} tx="home:developmentBuild" />
            )}
          </View>
        </Pressable>
      )
    },
    [handlePress, showAllApps, showPopover, pendingPackages, iconRadius],
  )

  // Non-gated path (home grid): unchanged — plain skeleton while showPlaceholders,
  // then grid. (readyToReveal === !showPlaceholders here since iconsReady is true.)
  // Home draws the menu itself, above its blurred page.
  useEffect(() => {
    if (!onMenu || showAllApps) return
    onMenu(
      popoverVisible
        ? {
            app: liveSelectedApp ?? null,
            position: popoverPosition,
            actions: popoverActions,
            under: HOME_ITEM_HEIGHT,
            onClose: dismissPopover,
          }
        : null,
    )
  }, [onMenu, showAllApps, popoverVisible, popoverPosition, popoverActions, dismissPopover, liveSelectedApp])

  if (!gateOnIconsReady) {
    if (!readyToReveal) {
      return <PlaceholderGrid count={skeletonCount || PLACEHOLDER_COUNT} />
    }
    if (!showAllApps) {
      return (
        <View className="mt-5">
          <View ref={containerRef} className="flex-row flex-wrap" testID="home.apps">
            {visibleGridData.map((item) => (
              <View key={item.packageName} style={{width: `${100 / columns}%`, height: HOME_ITEM_HEIGHT}}>
                {renderItem({item})}
              </View>
            ))}
            <View style={{width: `${100 / columns}%`, height: HOME_ITEM_HEIGHT}}>
              <MoreTile onPress={onMore} />
            </View>
          </View>
          {!onMenu && (
            <AppPopover
              visible={popoverVisible}
              position={popoverPosition}
              actions={popoverActions}
              onClose={dismissPopover}
              under={HOME_ITEM_HEIGHT}
            />
          )}
        </View>
      )
    }
    return (
      <View className="flex-1 mt-3">
        <View ref={containerRef}>
          <DraggableMasonryList
            data={visibleGridData}
            renderItem={renderItem}
            rowGap={0}
            columnGap={0}
            columns={columns}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onDragChange={handleDragChange}
            overDrag="none"
            showDropIndicator={false}
            sortEnabled={!showAllApps}
            swapMode={showAllApps}
            dropIndicatorStyle={{backgroundColor: theme.colors.primary_foreground, borderWidth: 0}}
          />
        </View>
        <AppPopover
          visible={popoverVisible}
          position={popoverPosition}
          actions={popoverActions}
          onClose={dismissPopover}
        />
      </View>
    )
  }

  if (showPlaceholders) {
    return <PlaceholderGrid count={skeletonCount || PLACEHOLDER_COUNT} pulse={skeletonPulse} />
  }

  // Gated path (all-apps sheet): the masonry grid renders empty until it measures
  // its width (onLayout) and paints, so revealing on mount flashes an empty grid.
  // We mount the grid IN NORMAL FLOW (so it measures, scrolls, and drives the
  // sheet's content height) but keep it invisible (opacity 0) under a skeleton
  // cover. The cover is the same skeleton, absolutely filling the container; a
  // minHeight keeps it laid out correctly before the grid has any measured height
  // (otherwise the absolute child collapses). Once the grid wrapper reports a real
  // measured height we fade to the grid — skeleton → filled icons, no empty flash,
  // no second skeleton, no layout jump.
  const covering = skeletonOverlayVisible
  return (
    <View className="flex-1 mt-3" style={covering ? {minHeight: skeletonMinHeight(columns)} : undefined}>
      <View ref={containerRef} onLayout={handleGridWrapperLayout} style={{opacity: covering ? 0 : 1}}>
        <DraggableMasonryList
          data={visibleGridData}
          renderItem={renderItem}
          rowGap={0}
          columnGap={0}
          columns={columns}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
          onDragChange={handleDragChange}
          overDrag="none"
          showDropIndicator={false}
          sortEnabled={!showAllApps}
          swapMode={showAllApps}
          dropIndicatorStyle={{backgroundColor: theme.colors.primary_foreground, borderWidth: 0}}
        />
      </View>
      {covering && (
        <View style={FILL} pointerEvents="none">
          <PlaceholderGrid asCover count={skeletonCount || PLACEHOLDER_COUNT} />
        </View>
      )}
      <AppPopover
        visible={popoverVisible}
        position={popoverPosition}
        actions={popoverActions}
        onClose={dismissPopover}
      />
    </View>
  )
}
