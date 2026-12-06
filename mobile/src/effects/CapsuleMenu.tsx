import {Button, Icon, Text} from "@/components/ignite"
import {useAppTheme} from "@/contexts/ThemeContext"
import {useCapsuleStore} from "@/stores/capsule"
import {translate} from "@/i18n"

import {Dimensions, PixelRatio, Platform, Share, View} from "react-native"
import {Pressable} from "react-native-gesture-handler"
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
} from "react"
import {useSaferAreaInsets} from "@/contexts/SaferAreaContext"
import GlassView from "@/components/ui/GlassView"
import {usePathname} from "expo-router"
import {ClientApp, engine} from "@mentra/engine"
import {Directory, File, Paths} from "expo-file-system"
import * as ImageManipulator from "expo-image-manipulator"
import {captureMiniappPreview} from "@/utils/captureMiniappPreview"
import {Image as RNImage} from "react-native"
import {BottomSheetBackdrop, BottomSheetModal} from "@gorhom/bottom-sheet"
import AppIcon from "@/components/home/AppIcon"
import {SETTINGS, useSetting} from "@mentra/engine"
import {useNavigationStore} from "@/stores/navigation"
import {SYSTEM_APPS} from "@/constants/miniapps"
import {enqueueScreenshotPersistence} from "@/effects/screenshotPersistenceQueue"
import {useMiniappUpdateOffer} from "@/hooks/useMiniappUpdateOffer"

interface CapsuleButtonProps {
  onRightPress?: () => void
  onLeftPress?: () => void
}

function CapsuleButton({onRightPress, onLeftPress}: CapsuleButtonProps) {
  const {theme} = useAppTheme()

  // On Android, GlassView is just a plain View with no blur, so the capsule
  // needs an explicit background to stay readable over arbitrary app content.
  const androidStyle = Platform.OS === "android" ? {backgroundColor: theme.colors.primary_foreground} : undefined

  // just home button:
  // return (
  //   <GlassView
  //     transparent={true}
  //     className="flex-row justify-between rounded-full h-10.5 w-10.5 items-center"
  //     style={androidStyle}>
  //     <Pressable
  //       hitSlop={10}
  //       onPress={onRightPress}
  //       style={({pressed}) => [
  //         pressed && {backgroundColor: theme.colors.input},
  //         {
  //           position: "absolute",
  //           width: 42,
  //           height: 42,
  //           alignItems: "center",
  //           justifyContent: "center",
  //           borderRadius: 100,
  //           // borderTopRightRadius: 40,
  //           // borderBottomRightRadius: 40,
  //         },
  //       ]}>
  //       <Icon name={"house"} size={20} color={theme.colors.foreground} className="mb-0.5" />
  //     </Pressable>
  //   </GlassView>
  // )
  return (
    <GlassView
      transparent={false}
      className="flex-row justify-between rounded-full h-8 w-20 items-center bg-background/60"
      style={androidStyle}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={translate("navigation:minimizeMiniapp")}
        testID="miniapp.minimize"
        onAccessibilityTap={onLeftPress}
        accessibilityActions={[{name: "activate"}]}
        onAccessibilityAction={({nativeEvent}) => {
          if (nativeEvent.actionName === "activate") onLeftPress?.()
        }}
        hitSlop={10}
        onPress={onLeftPress}
        // className="w-8 h-full items-center justify-center rounded-l-full bg-red-500"
        style={({pressed}) => [
          pressed && {backgroundColor: theme.colors.input},
          {
            position: "absolute",
            left: 0,
            width: 40,
            height: "100%",
            alignItems: "center",
            justifyContent: "center",
            borderTopLeftRadius: 40,
            borderBottomLeftRadius: 40,
          },
        ]}>
        {/* <View className="relative -top-[1px] left-0 w-4 h-4">
          <View className="w-5.5 h-5.5 bg-input rounded-full z-0 absolute -top-0.5 -left-0.5" />
          <Icon name={"minus"} size={16} color={theme.colors.foreground} className="z-0 absolute top-[1px] left-[1px]" />
        </View> */}
        {/* <View className="border-1 border-red-500"> */}
        <Icon name="minimize" size={13} color={theme.colors.foreground} className="mr-0.5" />
        {/* </View> */}
      </Pressable>
      <View className="h-4 w-px bg-primary-foreground absolute left-1/2 -translate-x-1/2" />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={translate("navigation:closeMiniapp")}
        testID="miniapp.close"
        onAccessibilityTap={onRightPress}
        accessibilityActions={[{name: "activate"}]}
        onAccessibilityAction={({nativeEvent}) => {
          if (nativeEvent.actionName === "activate") onRightPress?.()
        }}
        hitSlop={10}
        onPress={onRightPress}
        style={({pressed}) => [
          pressed && {backgroundColor: theme.colors.input},
          {
            position: "absolute",
            right: 0,
            width: 40,
            height: "100%",
            alignItems: "center",
            justifyContent: "center",
            borderTopRightRadius: 40,
            borderBottomRightRadius: 40,
          },
        ]}>
        {/* position circle under the icon: */}
        {/* <View className="relative -top-[1px] left-0 w-4 h-4">
          <View className="w-5.5 h-5.5 bg-input rounded-full z-0 absolute -top-0.5 -left-0.5" />
          <Icon name={"x"} size={16} color={theme.colors.foreground} className="z-0 absolute top-[1px] left-[1px]" />
        </View> */}
        <Icon name={"close"} size={14} color={theme.colors.foreground} className="z-0 ml-0.5" />
      </Pressable>
    </GlassView>
  )
}

/**
 * The update offered for the open miniapp: a small Update button beside its capsule, like an OS's software-update
 * notice. It covers nothing and can be ignored: the update then installs once the miniapp closes. Pressed, the
 * miniapp closes, updates and opens again.
 */
function UpdateOfferButton({packageName, appName}: {packageName: string; appName?: string}) {
  const {theme} = useAppTheme()
  const offer = useMiniappUpdateOffer(packageName)
  if (!offer) return null
  const name = appName ?? engine.miniapps.list().find((app) => app.packageName === packageName)?.name ?? packageName
  const androidStyle = Platform.OS === "android" ? {backgroundColor: theme.colors.primary_foreground} : undefined
  return (
    <GlassView
      transparent={false}
      className="rounded-full h-8 mr-2 items-center justify-center bg-background/60"
      style={androidStyle}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={translate("fleet:updateOfferLabel", {name})}
        testID="miniapp.update"
        onAccessibilityTap={() => engine.miniapps.acceptUpdate(packageName)}
        hitSlop={10}
        onPress={() => engine.miniapps.acceptUpdate(packageName)}
        // Gesture handler's Pressable takes no className: its layout goes through style, as the capsule's buttons do.
        style={({pressed}) => [
          pressed && {backgroundColor: theme.colors.input},
          {flexDirection: "row", alignItems: "center", height: 32, paddingHorizontal: 12, borderRadius: 100},
        ]}>
        <Icon name="download" size={13} color={theme.colors.foreground} />
        <Text
          tx="fleet:updateOffer"
          style={{marginLeft: 4, fontSize: 13, lineHeight: 16, fontWeight: "600", color: theme.colors.foreground}}
        />
      </Pressable>
    </GlassView>
  )
}

/**
 * App-wide capsule button host. Mount once in AllEffects. Reads the active
 * registration from useCapsuleStore (populated by useRegisterCapsule from each
 * miniapp screen) and renders the house-icon button when the current pathname
 * matches the registration's visibleOnRoutes. The screenshot focus effect is
 * owned by useRegisterCapsule, not here, because useFocusEffect must run inside
 * a screen.
 */
export default function CapsuleMenu({forceShow}: {forceShow: boolean}) {
  const active = useCapsuleStore((s) => s.active)
  const pathname = usePathname()
  const insets = useSaferAreaInsets()
  const {theme} = useAppTheme()
  const bottomSheetRef = useRef<BottomSheetModal>(null)
  let top = theme.spacing.s2
  let right = theme.spacing.s4
  top += active?.offsetTop ?? 0
  right += active?.offsetRight ?? 0
  top += insets.top
  // Miniapps fill the screen to its sides, so the capsule keeps clear of a side status area too (a foldable's cover
  // screen), as it does of the status bar.
  right += insets.right

  if (!forceShow) {
    const isOnAllowedRoute = useMemo(() => {
      if (!active) return false
      const routes = active.visibleOnRoutes
      if (!routes || routes.length === 0) return true
      return routes.some((r) => pathname === r || pathname.startsWith(r.endsWith("/") ? r : r + "/"))
    }, [active, pathname])

    if (!active || !isOnAllowedRoute) return null
  }

  return (
    <View
      className="z-12 absolute items-center justify-end flex-row"
      style={{top: top, right: right}}
      pointerEvents="box-none">
      {active && <UpdateOfferButton packageName={active.packageName} appName={active.appNameOverride} />}
      <CapsuleButton
        onRightPress={() => active?.handleRightPress(true)}
        onLeftPress={() => active?.handleLeftPress(true)}
      />
      {/* <MiniAppMoreActionsSheet
        ref={bottomSheetRef}
        packageName={active?.packageName ?? ""}
        appNameOverride={active?.appNameOverride}
        iconUrlOverride={active?.iconUrlOverride}
      /> */}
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
