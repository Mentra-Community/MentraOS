import {useFocusEffect} from "expo-router/react-navigation"
import {BgTimer, engine, useAppsLoadFailed, useAppsPending, useRefresh} from "@mentra/engine"
import {BlurTargetView, BlurView} from "expo-blur"
import {useCallback, useEffect, useRef, useState, type ComponentRef} from "react"
import {useWindowDimensions, View} from "react-native"
import Animated, {FadeIn, FadeOut, useAnimatedStyle, useSharedValue, withTiming} from "react-native-reanimated"

import {MentraLogo} from "@/components/brands/MentraLogo"
import AppSwitcher from "@/components/home/AppSwitcher"
import AppIcon from "@/components/home/AppIcon"
import {AppPopover, AppsGrid, HOME_ICON_SIZE, homeAppName, type HomeMenu} from "@/components/home/AppsGrid"
import {CustomBackground} from "@/components/home/CustomBackground"
import {GlassesStatus} from "@/components/home/DeviceStatus"
import {HomeSearch, HomeSearchBar} from "@/components/home/HomeSearch"
import {MiniappInstallStatus} from "@/components/home/MiniappInstallStatus"
import {Button, Screen, Text} from "@/components/ignite"
import {useSaferAreaInsets} from "@/contexts/SaferAreaContext"
import {useAppTheme} from "@/contexts/ThemeContext"
import {attemptReconnectToDefaultWearable} from "@/effects/Reconnect"
import {useEngineSnapshot} from "@/hooks/useEngineSnapshot"
import {openInstalledMiniapp} from "@/services/miniapps/miniappInstallFlow"
import {appSwitcherProgress} from "@/stores/appSwitcher"
import {cancelLeftoverPairing} from "@/utils/PairingUtils"

/** The logo sits this far below the open glasses card's lower edge, so the card opens over its own space only. */
const LOGO_BELOW_CARD = 20
/**
 * Extra space above the apps, so the gap from the search bar to the icons is the gap from the logo to the search bar:
 * the wordmark's letters end ~13 above its box, then pb-7 (28) and the bar's ~13 of shadow make that gap ~54; below the
 * bar its ~13 of shadow, the grid's mt-5 (20) and a tile's pt-2 (8) make ~41.
 */
const APPS_EXTRA_GAP = 11
/** The apps are inset a little from the page's sides, so their columns sit closer to the middle. */
const APPS_SIDE_INSET = 12

/** Fills its parent, as StyleSheet.absoluteFill did. */
const FILL = {position: "absolute", top: 0, right: 0, bottom: 0, left: 0} as const

const MARK_GREEN = "#36DD89"
const EDGE = 24

export default function Homepage() {
  const refreshApps = useRefresh()
  // A failed first refresh() with nothing cached used to leave an empty grid until the app restarted (#1222).
  const appsLoadFailed = useAppsLoadFailed()
  const appsPending = useAppsPending()
  // Pairing-identity read-model: none | pending (chosen, never paired) | paired.
  const identity = useEngineSnapshot(engine.pairing.identity, (onChange) => engine.pairing.onIdentity(onChange))
  const pairedModel = identity.kind === "paired" ? identity.model : ""
  const glassesState = useEngineSnapshot(engine.glasses.status, (onChange) => engine.glasses.onStatus(onChange)).state
  const glassesConnected = glassesState === "connected"
  const isSearching = useEngineSnapshot(engine.pairing.scanning, (onChange) => engine.pairing.onScanning(onChange))
  // A pending selection is a pairing in progress. While the link is connecting or bonding it may
  // still finish (Android keeps the service running when the app is swiped away), and connected
  // means it just promoted with the identity echo still landing. Only an idle link means the user
  // left the flow without finishing it.
  const leftoverPairingModel = identity.kind === "pending" && glassesState === "disconnected" ? identity.model : ""
  // One cancel per model per visit: a failed save restores the marker, which must not retry in a loop.
  const cancelledLeftoverRef = useRef("")
  const hasAttemptedInitialConnect = useRef(false)
  const swipeProgress = appSwitcherProgress
  const insets = useSaferAreaInsets()
  const blurTargetRef = useRef<ComponentRef<typeof View>>(null)
  const {theme} = useAppTheme()
  const {height} = useWindowDimensions()
  // Where Home's search bar was on screen when search opened, or null while search is closed.
  const rootRef = useRef<ComponentRef<typeof View>>(null)
  const [menu, setMenu] = useState<HomeMenu | null>(null)
  // The menu is measured in the window and drawn in this screen: take the screen's own place off.
  const showMenu = useCallback((next: HomeMenu | null) => {
    const target = rootRef.current
    if (!next || !target) return setMenu(next)
    target.measureInWindow((x, y) => {
      const {screenX, screenY} = next.position
      setMenu({...next, position: {...next.position, screenX: screenX - x, screenY: screenY - y}})
    })
  }, [])
  const [searchFromY, setSearchFromY] = useState<number | null>(null)
  const searching = searchFromY !== null
  // Search opened from the More tile, to look through every miniapp: no keyboard.
  const [browsing, setBrowsing] = useState(false)
  const searchBarRef = useRef<ComponentRef<typeof View>>(null)
  // The bar is measured in the window and search is laid out in this screen: take the screen's own place off.
  const openSearch = useCallback((windowY: number, browse: boolean) => {
    rootRef.current?.measureInWindow((_x, rootY) => {
      setBrowsing(browse)
      setSearchFromY(windowY - rootY)
    })
  }, [])
  // More lists every miniapp: search, before anything is typed, rising from the bar as it does when the bar is tapped.
  const openMore = useCallback(() => {
    searchBarRef.current?.measureInWindow((_x, windowY) => openSearch(windowY, true))
  }, [openSearch])
  const glassesShown = useSharedValue(1)
  useEffect(() => {
    glassesShown.value = withTiming(searching ? 0 : 1, {duration: searching ? 80 : 120})
  }, [searching, glassesShown])
  const glassesStyle = useAnimatedStyle(() => ({opacity: glassesShown.value}))
  const top = insets.top + 8
  // The page is laid out once, below where the open glasses card reaches: opening and closing it moves nothing.
  const [openCardBottom, setOpenCardBottom] = useState(0)
  const pageTop = Math.max(top + 70, height * 0.25, openCardBottom + LOGO_BELOW_CARD)

  useFocusEffect(
    useCallback(() => {
      // timeout allows for screenshots to be saved and read back from storage in time:
      BgTimer.setTimeout(() => {
        refreshApps()
      }, 250)
    }, [refreshApps]),
  )

  useFocusEffect(
    useCallback(() => {
      if (!leftoverPairingModel || cancelledLeftoverRef.current === leftoverPairingModel) return
      cancelledLeftoverRef.current = leftoverPairingModel
      void cancelLeftoverPairing()
    }, [leftoverPairingModel]),
  )
  useFocusEffect(
    useCallback(
      () => () => {
        cancelledLeftoverRef.current = ""
      },
      [],
    ),
  )

  useEffect(() => {
    const attemptInitialConnect = async () => {
      if (hasAttemptedInitialConnect.current) {
        return
      }
      let attempted = await attemptReconnectToDefaultWearable()
      if (attempted) {
        hasAttemptedInitialConnect.current = true
      }
    }

    attemptInitialConnect()
  }, [glassesConnected, isSearching, pairedModel])

  return (
    <Screen preset="fixed" className="px-0" KeyboardAvoidingViewProps={{enabled: false}}>
      <BlurTargetView ref={blurTargetRef} style={{flex: 1}}>
        <CustomBackground />
        <View ref={rootRef} collapsable={false} style={{flex: 1, paddingHorizontal: EDGE, paddingTop: pageTop}}>
          <View className="items-center pb-7">
            <MentraLogo width={170} height={46} color={theme.colors.foreground} markColor={MARK_GREEN} />
          </View>
          <View ref={searchBarRef} collapsable={false}>
            <HomeSearchBar onOpen={(windowY) => openSearch(windowY, false)} hidden={searching} />
          </View>
          <MiniappInstallStatus />
          <View style={{flex: 1, marginTop: APPS_EXTRA_GAP, paddingHorizontal: APPS_SIDE_INSET}}>
            {appsLoadFailed ? (
              <View className="items-center py-8">
                <Text tx="home:appsLoadFailed" className="text-foreground mb-3" />
                <Button tx="common:tryAgain" preset="secondary" onPress={() => void refreshApps()} />
              </View>
            ) : (
              // The cached list shows at once on cold boot; placeholders only cover a first launch with no cache.
              <AppsGrid onMenu={showMenu} onMore={openMore} showPlaceholders={appsPending} />
            )}
          </View>
        </View>
        {/* Search covers the glasses; they fade back once it has closed. */}
        <Animated.View style={[FILL, glassesStyle]} pointerEvents={searching ? "none" : "box-none"}>
          <GlassesStatus top={top} edge={EDGE} suspended={searching} onOpenBottom={setOpenCardBottom} />
        </Animated.View>
        {searching && (
          <HomeSearch
            fromY={searchFromY}
            top={top}
            browse={browsing}
            onClose={() => setSearchFromY(null)}
            onOpenApp={(app) => openInstalledMiniapp(app.packageName, "zoom")}
          />
        )}
      </BlurTargetView>
      {/* A long-press menu: the page blurs behind it, so the menu is the one sharp thing on screen. */}
      {menu && (
        <Animated.View style={FILL} entering={FadeIn.duration(140)} exiting={FadeOut.duration(120)}>
          <BlurView
            style={FILL}
            intensity={30}
            tint={theme.isDark ? "dark" : "light"}
            blurTarget={blurTargetRef}
            blurMethod="dimezisBlurViewSdk31Plus"
          />
          {/* The held miniapp stays sharp, where its tile is, so the menu says what it is for. */}
          {menu.app && (
            <View
              pointerEvents="none"
              className="absolute items-center pt-2"
              style={{left: menu.position.screenX, top: menu.position.screenY, width: menu.position.width}}>
              <AppIcon app={menu.app} style={{width: HOME_ICON_SIZE, height: HOME_ICON_SIZE}} instant />
              <Text
                className="text-center mt-1.5 text-muted-foreground text-[11px]"
                numberOfLines={1}
                text={homeAppName(menu.app.name)}
              />
            </View>
          )}
          <AppPopover
            visible
            position={menu.position}
            actions={menu.actions}
            under={menu.under}
            onClose={menu.onClose}
            inWindow
          />
        </Animated.View>
      )}
      <AppSwitcher swipeProgress={swipeProgress} blurTargetRef={blurTargetRef} />
    </Screen>
  )
}
