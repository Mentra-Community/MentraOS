import {Icon, Text} from "@/components/ignite"
import {useAppTheme} from "@/contexts/ThemeContext"
import {useCapsuleStore} from "@/stores/capsule"
import {translate} from "@/i18n"

import {PixelRatio, Platform, View, Image as RNImage} from "react-native"
import {Pressable} from "react-native-gesture-handler"
import {useEffect, useMemo, useState, useSyncExternalStore, type ComponentRef} from "react"
import {useSaferAreaInsets} from "@/contexts/SaferAreaContext"
import GlassView from "@/components/ui/GlassView"
import {CapsulePressable, SideColumnButton} from "@/components/ui/SideColumnButton"
import {usePathname} from "expo-router"
import {engine, isDevelopmentApp} from "@mentra/engine"
import {sideColumnEdge} from "@mentra/engine-host-internal"
import type {
  MiniappActionIcon,
  MiniappChromeAction,
  MiniappChromeTab,
  MiniappChromeTabs,
} from "@mentra/engine/miniapp-view"
import {
  ChevronLeft,
  CircleQuestionMark,
  Ellipsis,
  Info,
  Pencil,
  Plus,
  Search,
  Settings,
  Share as ShareGlyph,
  UserRound,
  type LucideIcon,
} from "lucide-react-native"
import {SvgXml} from "react-native-svg"
import {
  SIDE_COLUMN_AXIS,
  SIDE_COLUMN_CAPSULE_TOP,
  SIDE_COLUMN_CONTROL,
  SIDE_COLUMN_GAP,
  SIDE_COLUMN_RAIL_BOTTOM,
  useSideColumnStore,
} from "@/stores/sideColumn"
import {Directory, File, Paths} from "expo-file-system"
import * as ImageManipulator from "expo-image-manipulator"
import {captureMiniappPreview} from "@/utils/captureMiniappPreview"
import {enqueueScreenshotPersistence} from "@/effects/screenshotPersistenceQueue"

interface CapsuleButtonProps {
  onRightPress?: () => void
  onLeftPress?: () => void
  /** Minimize above close, for a side status column. */
  vertical?: boolean
  /** The miniapp's own action, the capsule's first button. Not in a column, where it is a round button of its own. */
  action?: MiniappChromeAction | null
  onActionPress?: () => void
}

/** The width of each of the horizontal capsule's buttons; `capsuleMenuRect` tells the miniapp's page the same. */
const CAPSULE_BUTTON_WIDTH = 40

/**
 * Where the capsule goes. Over the content, in the top-right corner inside the safe area; or, on a screen with its
 * status in a column at the side (iPhone Duo folded, or opened in landscape), in that column, under the clock: the
 * system puts an app's own controls there, Back and Close first, and the miniapp keeps all of its own width. The
 * miniapp's page is told the same (`sideColumnEdge`).
 */
export function useCapsulePlacement(
  offsetTop = 0,
  offsetRight = 0,
): {vertical: boolean; top: number; right?: number; left?: number} {
  const insets = useSaferAreaInsets()
  const {theme} = useAppTheme()
  const edge = sideColumnEdge(insets)
  if (edge === "right") {
    return {vertical: true, top: SIDE_COLUMN_CAPSULE_TOP, right: SIDE_COLUMN_AXIS - SIDE_COLUMN_CONTROL / 2}
  }
  if (edge === "left") {
    return {vertical: true, top: SIDE_COLUMN_CAPSULE_TOP, left: SIDE_COLUMN_AXIS - SIDE_COLUMN_CONTROL / 2}
  }
  // Miniapps fill the screen to its sides, so the capsule keeps clear of a side inset too, as it does of the status bar.
  return {
    vertical: false,
    top: theme.spacing.s2 + offsetTop + insets.top,
    right: theme.spacing.s4 + offsetRight + insets.right,
  }
}

const ACTION_ICONS: Record<MiniappActionIcon, LucideIcon> = {
  settings: Settings,
  account: UserRound,
  info: Info,
  help: CircleQuestionMark,
  more: Ellipsis,
  add: Plus,
  search: Search,
  share: ShareGlyph,
  edit: Pencil,
}

/** A miniapp's action as the capsule draws it: its icon, or the account's initials. */
function ActionGlyph({action, size}: {action: MiniappChromeAction; size: number}) {
  const {theme} = useAppTheme()
  if (action.avatar) {
    return (
      <View
        className="items-center justify-center rounded-full border-[1.5px] border-primary"
        style={{width: size + 6, height: size + 6}}>
        <Text
          className="text-foreground font-semibold"
          style={{fontSize: Math.round(size * 0.55), lineHeight: size}}
          text={action.avatar}
        />
      </View>
    )
  }
  const Glyph = ACTION_ICONS[action.icon]
  return <Glyph size={size} color={theme.colors.foreground} />
}

function CapsuleButton({onRightPress, onLeftPress, vertical = false, action, onActionPress}: CapsuleButtonProps) {
  const {theme} = useAppTheme()

  // On Android, GlassView is just a plain View with no blur, so the capsule
  // needs an explicit background to stay readable over arbitrary app content.
  const androidStyle = Platform.OS === "android" ? {backgroundColor: theme.colors.primary_foreground} : undefined
  const round = vertical ? SIDE_COLUMN_CONTROL : CAPSULE_BUTTON_WIDTH
  const first = vertical
    ? {width: "100%" as const, height: SIDE_COLUMN_CONTROL, borderTopLeftRadius: round, borderTopRightRadius: round}
    : {width: CAPSULE_BUTTON_WIDTH, height: "100%" as const, borderTopLeftRadius: round, borderBottomLeftRadius: round}
  const middle = {width: CAPSULE_BUTTON_WIDTH, height: "100%" as const}
  const last = vertical
    ? {
        width: "100%" as const,
        height: SIDE_COLUMN_CONTROL,
        borderBottomLeftRadius: round,
        borderBottomRightRadius: round,
      }
    : {
        width: CAPSULE_BUTTON_WIDTH,
        height: "100%" as const,
        borderTopRightRadius: round,
        borderBottomRightRadius: round,
      }
  const divider = vertical ? (
    <View className="w-4 h-px bg-primary-foreground" />
  ) : (
    <View className="h-4 w-px bg-primary-foreground" />
  )
  // In a column the action is a round button under the capsule, drawn by CapsuleMenu.
  const firstAction = !vertical && action ? action : null

  return (
    <GlassView
      transparent={false}
      className={`rounded-full items-center bg-background/60 ${vertical ? "flex-col" : "flex-row h-8"}`}
      style={[
        androidStyle,
        vertical
          ? {width: SIDE_COLUMN_CONTROL, height: SIDE_COLUMN_CONTROL * 2}
          : {width: CAPSULE_BUTTON_WIDTH * (firstAction ? 3 : 2)},
      ]}>
      {firstAction && (
        <>
          <CapsulePressable label={firstAction.label} testID="miniapp.action" onPress={onActionPress} style={first}>
            <ActionGlyph action={firstAction} size={15} />
          </CapsulePressable>
          {divider}
        </>
      )}
      <CapsulePressable
        label={translate("navigation:minimizeMiniapp")}
        testID="miniapp.minimize"
        onPress={onLeftPress}
        style={firstAction ? middle : first}>
        <Icon
          name="minimize"
          size={13}
          color={theme.colors.foreground}
          className={vertical || firstAction ? "" : "mr-0.5"}
        />
      </CapsulePressable>
      {divider}
      <CapsulePressable
        label={translate("navigation:closeMiniapp")}
        testID="miniapp.close"
        onPress={onRightPress}
        style={last}>
        <Icon name={"close"} size={14} color={theme.colors.foreground} className={vertical ? "z-0" : "z-0 ml-0.5"} />
      </CapsulePressable>
    </GlassView>
  )
}

/** A tab's icon: the miniapp's own drawing in the colour given, or the label's first letter when it gave none. */
function TabGlyph({tab, color}: {tab: MiniappChromeTab; color: string}) {
  const [failed, setFailed] = useState(false)
  if (tab.icon && !failed) {
    return <SvgXml xml={tab.icon} width={21} height={21} color={color} onError={() => setFailed(true)} />
  }
  return <Text className="font-semibold text-[15px]" style={{color}} text={tab.label.slice(0, 1).toUpperCase()} />
}

/** A miniapp's tabs as a rail at the foot of the side column: the system puts an app's tab bar there. */
function TabRail({tabs, onPress}: {tabs: MiniappChromeTabs; onPress: (id: string) => void}) {
  const {theme} = useAppTheme()
  const androidStyle = Platform.OS === "android" ? {backgroundColor: theme.colors.primary_foreground} : undefined
  return (
    <GlassView
      transparent={false}
      className="rounded-full items-center bg-background/60 py-1"
      style={[androidStyle, {width: SIDE_COLUMN_CONTROL + 8}]}>
      {tabs.items.map((tab) => {
        const selected = tab.id === tabs.value
        return (
          <Pressable
            key={tab.id}
            accessibilityRole="tab"
            accessibilityLabel={tab.label}
            accessibilityState={{selected}}
            testID={`miniapp.tab.${tab.id}`}
            onPress={() => onPress(tab.id)}
            style={({pressed}) => [
              {
                width: SIDE_COLUMN_CONTROL,
                height: SIDE_COLUMN_CONTROL,
                borderRadius: SIDE_COLUMN_CONTROL,
                alignItems: "center",
                justifyContent: "center",
              },
              selected && {backgroundColor: tabs.tint ?? theme.colors.foreground},
              pressed && !selected && {backgroundColor: theme.colors.input},
            ]}>
            <TabGlyph
              tab={tab}
              color={selected ? (tabs.tint ? "#ffffff" : theme.colors.background) : theme.colors.muted_foreground}
            />
          </Pressable>
        )
      })}
    </GlassView>
  )
}

/**
 * The dev app's marker in the miniapp's header (spec, "A miniapp's identity is its origin"): a small "Dev" chip beside
 * the capsule, so a dev build (`<pkg>@dev`, `<pkg>@local`) is never mistaken for the release beside it, and "last
 * snapshot" while its development server doesn't answer and it runs the last build it served.
 */
function DevChip({appId, vertical = false}: {appId: string; vertical?: boolean}) {
  const serverAway = useSyncExternalStore(engine.miniapps.onDevServerChanged, () =>
    engine.miniapps.isDevServerAway(appId),
  )
  return (
    <View
      testID="miniapp.devChip"
      accessibilityRole="text"
      className={`${vertical ? "" : "mr-2"} h-6 px-2 rounded-full items-center justify-center bg-background/60 border border-border`}>
      <Text
        className="text-foreground text-[11px] font-semibold"
        tx={serverAway ? "navigation:devBuildLastSnapshot" : "navigation:devBuild"}
      />
    </View>
  )
}

/** Counts a capsule drawn in the side column, so a screen's own Back goes under it rather than in its place. */
function useCapsuleShown(shown: boolean) {
  useEffect(() => (shown ? useSideColumnStore.getState().capsuleShown() : undefined), [shown])
}

/**
 * App-wide capsule button host. Mount once in AllEffects. Reads the active
 * registration from useCapsuleStore (populated by useRegisterCapsule from each
 * miniapp screen) and renders the capsule when the current pathname
 * matches the registration's visibleOnRoutes. The screenshot focus effect is
 * owned by useRegisterCapsule, not here, because useFocusEffect must run inside
 * a screen.
 *
 * It also draws what the miniapp's page declared (`chrome`): its action as the capsule's first button, or, in a side
 * column, Back and the action as round buttons under the capsule and its tabs as a rail at the column's foot.
 */
export default function CapsuleMenu({forceShow}: {forceShow: boolean}) {
  const active = useCapsuleStore((s) => s.active)
  const pathname = usePathname()
  const {vertical, top, right, left} = useCapsulePlacement(active?.offsetTop, active?.offsetRight)
  const {theme} = useAppTheme()

  const isOnAllowedRoute = useMemo(() => {
    if (!active) return false
    const routes = active.visibleOnRoutes
    if (!routes || routes.length === 0) return true
    return routes.some((r) => pathname === r || pathname.startsWith(r.endsWith("/") ? r : r + "/"))
  }, [active, pathname])
  const shown = forceShow || (!!active && isOnAllowedRoute)
  useCapsuleShown(shown && vertical)

  if (!shown) return null

  const chrome = active?.chrome
  const press = active?.onChromePress
  const action = chrome?.action ?? null

  return (
    <>
      <View
        className={`z-12 absolute items-center ${vertical ? "flex-col justify-start" : "flex-row justify-end"}`}
        style={[{top, right, left}, vertical && {gap: SIDE_COLUMN_GAP}]}
        pointerEvents="box-none">
        {!vertical && active && isDevelopmentApp(active.packageName) && <DevChip appId={active.packageName} />}
        <CapsuleButton
          vertical={vertical}
          action={action}
          onActionPress={() => press?.({type: "action"})}
          onRightPress={() => active?.handleRightPress(true)}
          onLeftPress={() => active?.handleLeftPress(true)}
        />
        {vertical && chrome?.back && (
          <SideColumnButton
            label={translate("common:back")}
            testID="miniapp.back"
            onPress={() => press?.({type: "back"})}>
            <ChevronLeft size={22} color={theme.colors.foreground} />
          </SideColumnButton>
        )}
        {vertical && action && (
          <SideColumnButton label={action.label} testID="miniapp.action" onPress={() => press?.({type: "action"})}>
            <ActionGlyph action={action} size={20} />
          </SideColumnButton>
        )}
        {vertical && active && isDevelopmentApp(active.packageName) && <DevChip appId={active.packageName} vertical />}
      </View>
      {vertical && chrome?.tabs && (
        <View
          className="z-12 absolute items-center"
          style={{
            bottom: SIDE_COLUMN_RAIL_BOTTOM,
            // Centred on the column's line, as the capsule is.
            ...(right !== undefined ? {right: right - 4} : {left: (left ?? 0) - 4}),
          }}
          pointerEvents="box-none">
          <TabRail tabs={chrome.tabs} onPress={(id) => press?.({type: "tab", id})} />
        </View>
      )}
    </>
  )
}

/**
 * The capsule as a screen not yet registered draws it (a link's screen, before its miniapp has one): the same place
 * and look as CapsuleMenu, so the miniapp's own capsule takes over without anything moving.
 */
export function CapsuleOnly({onClose, onMinimize}: {onClose: () => void; onMinimize: () => void}) {
  const {vertical, top, right, left} = useCapsulePlacement()
  useCapsuleShown(vertical)
  return (
    <View
      className="z-12 absolute items-center justify-end flex-row"
      style={{top, right, left}}
      pointerEvents="box-none">
      <CapsuleButton vertical={vertical} onRightPress={onClose} onLeftPress={onMinimize} />
    </View>
  )
}

/** Longest we'll delay a close waiting for the UI to go idle before capturing. */
const CAPTURE_SETTLE_TIMEOUT_MS = 300
let screenshotFileSequence = 0

/**
 * Resolve once the UI has settled enough to photograph, or after
 * CAPTURE_SETTLE_TIMEOUT_MS, whichever comes first. Two nested frames: the
 * first lets React commit the released pressed state, the second lets the
 * native view tree draw it.
 */
function settleBeforeCapture(): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve()
    }
    const guard = setTimeout(finish, CAPTURE_SETTLE_TIMEOUT_MS)
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        clearTimeout(guard)
        finish()
      }),
    )
  })
}

export async function captureScreenshot(
  viewShotRef: React.RefObject<ComponentRef<typeof View> | null>,
  packageName: string,
  topInsetOffset: number = 0,
  options: {settle?: boolean} = {},
) {
  if (options.settle) await settleBeforeCapture()
  const persist = await captureScreenshotForLater(viewShotRef, packageName, topInsetOffset)
  await persist?.()
}

/** Capture the current pixels now; defer processing and publication until after dismissal. */
export async function captureScreenshotForLater(
  viewShotRef: React.RefObject<ComponentRef<typeof View> | null>,
  packageName: string,
  topInsetOffset: number = 0,
): Promise<(() => Promise<void>) | undefined> {
  if (!viewShotRef.current) return

  let screenshotUri: string
  try {
    screenshotUri = await captureMiniappPreview(viewShotRef)
  } catch (error) {
    console.warn("screenshot capture failed:", error)
    return
  }

  return async () => {
    try {
      if (Platform.OS === "ios") {
        const {width, height} = await new Promise<{width: number; height: number}>((resolve, reject) => {
          RNImage.getSize(screenshotUri, (w, h) => resolve({width: w, height: h}), reject)
        })
        let amountToChop = topInsetOffset * PixelRatio.get()
        amountToChop = 0
        const context = ImageManipulator.ImageManipulator.manipulate(screenshotUri)
        context.crop({originX: 0, originY: amountToChop, width, height: height - amountToChop})
        const imageRef = await context.renderAsync()
        const cropped = await imageRef.saveAsync({
          format: ImageManipulator.SaveFormat.JPEG,
          compress: 0.1,
        })
        screenshotUri = cropped.uri
      }

      await enqueueScreenshotPersistence(async () => {
        const screenshotDirectory = new Directory(Paths.document, "miniapp-screenshots")
        if (!screenshotDirectory.exists) screenshotDirectory.create()

        const safePackageName = packageName.replace(/[^a-zA-Z0-9._-]/g, "_")
        // Unique filename per capture. The app switcher renders this uri through
        // expo-image, which caches by uri, so reusing one path meant every fresh
        // capture landed on disk but the card kept showing the first image ever
        // loaded (OS-1810). Changing the uri is what actually invalidates it.
        const prefix = `${safePackageName}-`
        const legacyName = `${safePackageName}.jpg`
        const captureId = `${Date.now()}-${screenshotFileSequence++}`
        const persistentFile = new File(screenshotDirectory, `${prefix}${captureId}.jpg`)
        new File(screenshotUri).copySync(persistentFile)

        // Publish the new URI before removing older files. Persistence is
        // serialized so another capture cannot publish a file this sweep deletes.
        await engine.miniapps.saveScreenshot(packageName, persistentFile.uri)

        for (const entry of screenshotDirectory.list()) {
          if (
            entry instanceof File &&
            (entry.name === legacyName || entry.name.startsWith(prefix)) &&
            entry.name !== persistentFile.name
          ) {
            try {
              entry.delete()
            } catch {
              // A stale file we can't remove is harmless; don't fail the capture.
            }
          }
        }
      })
    } catch (error) {
      console.warn("screenshot failed:", error)
    } finally {
      if (Platform.OS === "android") {
        try {
          new File(screenshotUri).delete()
        } catch {
          // Cache cleanup must not affect the saved preview or dismissal.
        }
      }
    }
  }
}

// interface MiniAppMoreActionsSheetProps {
//   packageName: string
//   appNameOverride?: string
//   iconUrlOverride?: string
// }

// export const MiniAppMoreActionsSheet = forwardRef<BottomSheetModal, MiniAppMoreActionsSheetProps>(
//   function MiniAppMoreActionsSheet({packageName, appNameOverride, iconUrlOverride}, ref) {
//     const {theme} = useAppTheme()
//     const screenHeight = Dimensions.get("window").height
//     const snapPoints = useMemo(() => [screenHeight < 700 ? "70%" : "50%"], [screenHeight])
//     const internalRef = useRef<BottomSheetModal>(null)
//     const insets = useSaferAreaInsets()
//     const [app, setApp] = useState<ClientApp | null>(null)
//     const [superMode] = useSetting(SETTINGS.super_mode.key)

//     useEffect(() => {
//       const storeApp = engine.miniapps.list().find((a) => a.packageName === packageName)
//       if (storeApp) {
//         setApp(storeApp)
//       } else if (appNameOverride || iconUrlOverride) {
//         // Dev-sideloaded miniapp not in the applet store — synthesize a minimal
//         // record so the sheet can show a name + icon.
//         setApp({
//           packageName,
//           name: appNameOverride ?? packageName,
//           logoUrl: iconUrlOverride ?? "",
//           loading: false,
//           running: true,
//           hidden: false,
//           healthy: true,
//           permissions: [],
//         } as unknown as ClientApp)
//       }
//     }, [packageName, appNameOverride, iconUrlOverride])

//     // Merge refs so both the parent and internal ref work
//     useImperativeHandle(ref, () => internalRef.current!)

//     const renderBackdrop = useCallback(
//       (props: any) => (
//         <BottomSheetBackdrop {...props} disappearsOnIndex={-1} appearsOnIndex={0} pressBehavior="close" />
//       ),
//       [],
//     )

//     const handleAddRemoveFromHome = useCallback(() => {
//       engine.miniapps.setHiddenStatus(packageName, !app?.hidden)
//       internalRef.current?.dismiss()
//       useNavigationStore.getState().clearHistoryAndGoHome()
//     }, [packageName, app?.hidden])

//     const handleFeedback = useCallback(() => {
//       internalRef.current?.dismiss()
//       useNavigationStore.getState().push("/miniapps/settings/feedback", {
//         triggerSource: "applet_capsule_menu",
//         triggerReason: "manual_bug_report",
//         sourceAppletPackageName: packageName,
//         sourceAppletName: app?.name,
//       })
//     }, [packageName, app?.name])

//     const handleSettings = useCallback(() => {
//       internalRef.current?.dismiss()
//       useNavigationStore.getState().push("/applet/settings", {
//         packageName: packageName,
//         appName: app?.name,
//       })
//     }, [packageName, app?.name])

//     const isSystemApp = SYSTEM_APPS.includes(packageName)
//     const size = 28

//     return (
//       <BottomSheetModal
//         ref={internalRef}
//         snapPoints={snapPoints}
//         backdropComponent={renderBackdrop}
//         enablePanDownToClose
//         enableDynamicSizing={false}
//         backgroundStyle={{backgroundColor: theme.colors.primary_foreground}}
//         handleIndicatorStyle={{backgroundColor: theme.colors.muted_foreground}}>
//         <View className="px-4 flex-1 gap-6" style={{paddingBottom: insets.bottom}}>
//           {/* <View className="gap-4 px-4 mb-2">
//             <Text className="text-lg font-bold text-foreground text-center" tx="home:incompatibleApps" />
//             <Text className="text-sm text-muted-foreground font-medium" tx="home:incompatibleAppsDescription" />
//           </View> */}

//           <View />

//           <View className="flex-row items-center justify-center gap-4">
//             {app && <AppIcon app={app as ClientApp} disableLoader={true} className="w-12 h-12" />}
//             <View className="gap-1 flex-col">
//               <Text className="text-lg font-bold text-foreground text-center" text={app?.name} />
//               {superMode && <Text className="text-sm text-chart-4 font-medium" text={app?.packageName} />}
//             </View>
//           </View>

//           <View className="flex-1 flex-row flex-wrap">
//             {/* <View className="flex-col gap-2 items-center w-16">
//               <Button compactIcon onPress={() => {}} preset="alternate" className="rounded-2xl w-16 h-16">
//                 <Icon name="share" color={theme.colors.foreground} size={size} />
//               </Button>
//               <Text className="text-sm text-muted-foreground w-full text-center" text="[settings]" />
//             </View> */}
//             <View className="flex-col gap-2 items-center w-1/4" style={isSystemApp ? {opacity: 0.8} : undefined}>
//               <Button
//                 compactIcon
//                 onPress={isSystemApp ? undefined : handleShare}
//                 preset="alternate"
//                 className="rounded-2xl w-16 h-16"
//                 disabled={isSystemApp}>
//                 <Icon name="share" color={theme.colors.foreground} size={size} />
//               </Button>
//               <Text className="text-sm text-muted-foreground w-full text-center" tx="appInfo:share" />
//             </View>
//             {app && app.hidden && (
//               <View className="flex-col gap-2 items-center w-1/4">
//                 <Button
//                   compactIcon
//                   onPress={handleAddRemoveFromHome}
//                   preset="alternate"
//                   className="rounded-2xl w-16 h-16">
//                   <Icon name="plus" color={theme.colors.foreground} size={size} />
//                 </Button>
//                 <Text className="text-sm text-muted-foreground w-full text-center" tx="appInfo:addToHome" />
//               </View>
//             )}
//             {app && !app.hidden && (
//               <View className="flex-col gap-2 items-center w-1/4">
//                 <Button
//                   compactIcon
//                   onPress={handleAddRemoveFromHome}
//                   preset="alternate"
//                   className="rounded-2xl w-16 h-16">
//                   <Icon name="minus" color={theme.colors.foreground} size={size} />
//                 </Button>
//                 <Text className="text-sm text-muted-foreground w-full text-center" tx="appInfo:removeFromHome" />
//               </View>
//             )}

//             <View className="flex-col gap-2 items-center w-1/4">
//               <Button compactIcon onPress={handleFeedback} preset="alternate" className="rounded-2xl w-16 h-16">
//                 <Icon name="message-2-star" color={theme.colors.foreground} size={size} />
//               </Button>
//               <Text className="text-sm text-muted-foreground w-full text-center" tx="appInfo:feedback" />
//             </View>

//             <View className="flex-col gap-2 items-center w-1/4" style={isSystemApp ? {opacity: 0.8} : undefined}>
//               <Button
//                 compactIcon
//                 onPress={isSystemApp ? undefined : handleSettings}
//                 preset="alternate"
//                 className="rounded-2xl w-16 h-16"
//                 disabled={isSystemApp}>
//                 <Icon name="cog" color={theme.colors.foreground} size={size} />
//               </Button>
//               <Text className="text-sm text-muted-foreground w-full text-center" tx="appInfo:settings" />
//             </View>

//             {/* Uninstall removed from 3-dot menu - users can uninstall from miniapp settings page */}
//             {/* {isUninstallable && (
//               <View className="flex-col gap-2 items-center w-1/4">
//                 <Button compactIcon onPress={handleUninstall} preset="alternate" className="rounded-2xl w-16 h-16">
//                   <Icon name="trash" color={theme.colors.destructive} size={size} />
//                 </Button>
//                 <Text className="text-sm text-muted-foreground w-full text-center" tx="appInfo:uninstall" />
//               </View>
//             )} */}
//           </View>

//           <View className="flex-1" />

//           <Button
//             tx="common:cancel"
//             onPress={() => {
//               internalRef.current?.dismiss()
//             }}
//           />
//         </View>
//       </BottomSheetModal>
//     )
//   },
// )
