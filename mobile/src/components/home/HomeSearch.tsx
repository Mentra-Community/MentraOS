import {getLastOpenTime, prepareMiniappLink, type ClientApp, type MiniappListing} from "@mentra/engine"
import {Image} from "expo-image"
import {ArrowLeft, ArrowUpLeft, Globe, Search, X} from "lucide-react-native"
import {useCallback, useEffect, useMemo, useRef, useState, type ComponentRef} from "react"
import {BackHandler, FlatList, Keyboard, Platform, Pressable, TextInput, View} from "react-native"
import type {NativeScrollEvent, NativeSyntheticEvent, ViewStyle} from "react-native"
import {AndroidSoftInputModes, KeyboardController, useGenericKeyboardHandler} from "react-native-keyboard-controller"
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated"
import {scheduleOnRN, scheduleOnUI} from "react-native-worklets"

import {RAISED_DARK} from "@/components/home/DeviceStatus"
import AppIcon from "@/components/home/AppIcon"
import {homeCandidates, pickHomeApps, useHomeAppsStore} from "@/components/home/homeApps"
import {keyboardOnScroll, type ScrollKeyboard} from "@/components/home/HomeSearchKeyboard"
import {RunningStack} from "@/components/home/RunningStack"
import {Text} from "@/components/ignite"
import {settingsPackageName} from "@/constants/miniapps"
import {showAlert} from "@/contexts/ModalContext"
import {useSaferAreaInsets} from "@/contexts/SaferAreaContext"
import {useAppTheme} from "@/contexts/ThemeContext"
import {useForegroundApps} from "@/hooks/useAppsExtras"
import {translate} from "@/i18n"
import {typography} from "@/theme/typography"
import {deploymentStore} from "@/services/deployment"
import {
  knownListingIconUrl,
  listingIconUrl,
  miniappAddress,
  searchMiniappDirectory,
  type DirectoryMiniapp,
} from "@/services/miniapps/miniappDirectory"
import {startMiniappInstallFromLink} from "@/services/miniapps/miniappInstallFlow"
import {installedAppForLink} from "@/components/home/linkedApp"
import {holdOpensUntil} from "@/stores/miniappLaunch"
import {LINK_ZOOM_KEY, miniappIconRect, registerMiniappIcon, setMiniappZoomOrigin} from "@/stores/miniappZoom"

export const SEARCH_BAR_HEIGHT = 54
const HOME_EDGE = 24
const SEARCH_EDGE = 12
const LINK_COLOR = "#1a73e8"
/** Longest an open waits for the keyboard to leave first: some keyboards take 400 ms to slide away. */
const KEYBOARD_GONE_MS = 450
/**
 * How far up the keyboard still is when the zoom is let start: the zoom waits a frame or two for its icon, so it starts
 * moving about as the keyboard lands.
 */
const KEYBOARD_NEARLY_GONE = 0.1
const RESULT_LIMIT = 20
/** A row's icon: the box a miniapp's screen zooms out of. */
const ROW_ICON_SIZE = 24
const ROW_ICON_RADIUS = 6
const EASING = Easing.bezier(0.3, 0.8, 0.25, 1)
/** Going back slides search away as it came, with an ease-out: 220 ms at first, now 1.5x as fast. */
const CLOSE_MS = 147
const CLOSE_EASING = Easing.out(Easing.cubic)
/**
 * Longest step the way back takes between two frames. Android can hold the app's frames for ~75 ms after a hardware
 * Back key (it leaves touch mode); a clock-driven slide would then jump half its way. Stepped by frames, it waits.
 */
const CLOSE_MAX_STEP_MS = 1000 / 60

/** Home's search bar as it rests: what to search, and the running miniapps at its end. Tapping it opens search. */
export function HomeSearchBar({onOpen, hidden}: {onOpen: (windowY: number) => void; hidden: boolean}) {
  useKnownAddresses()
  const {theme} = useAppTheme()
  const ref = useRef<ComponentRef<typeof View>>(null)
  const open = () => ref.current?.measureInWindow((_x, y) => onOpen(y))
  return (
    <View
      ref={ref}
      collapsable={false}
      className="flex-row items-center rounded-full pl-5 pr-3.5"
      style={[$bar, {backgroundColor: theme.isDark ? RAISED_DARK : theme.colors.background, opacity: hidden ? 0 : 1}]}>
      <Pressable
        accessibilityRole="search"
        accessibilityLabel={translate("home:searchPlaceholder")}
        testID="home.search.open"
        focusable={false}
        onPress={open}
        className="flex-1 flex-row items-center gap-3 h-full">
        <Search size={20} strokeWidth={2.2} color={theme.colors.muted_foreground} />
        <Text className="text-muted-foreground text-[15px] shrink" numberOfLines={1} tx="home:searchPlaceholder" />
      </Pressable>
      <RunningStack />
    </View>
  )
}

type Row = {key: string; name: string; address: string | null} & (
  | {kind: "installed"; app: ClientApp}
  | {kind: "listed"; listing: DirectoryMiniapp}
  // A link the person pasted or typed: the miniapp it serves once its miniapp.json is read, else the link itself.
  | {kind: "link"; url: string; listing: MiniappListing | null}
)

/**
 * A listed miniapp's icon: the directory's, or, when the directory names none, the one the miniapp's own manifest
 * declares. A blank square until one is known.
 */
function ListedIcon({listing}: {listing: DirectoryMiniapp}) {
  const [iconUrl, setIconUrl] = useState(() => knownListingIconUrl(listing))
  useEffect(() => {
    const known = knownListingIconUrl(listing)
    setIconUrl(known)
    if (known !== undefined) return
    let current = true
    listingIconUrl(listing).then((url) => {
      if (current) setIconUrl(url)
    })
    return () => {
      current = false
    }
  }, [listing])
  return iconUrl ? (
    <Image
      source={{uri: iconUrl}}
      style={{width: ROW_ICON_SIZE, height: ROW_ICON_SIZE, borderRadius: ROW_ICON_RADIUS}}
    />
  ) : (
    <View
      className="bg-primary-foreground"
      style={{width: ROW_ICON_SIZE, height: ROW_ICON_SIZE, borderRadius: ROW_ICON_RADIUS}}
    />
  )
}

/** A miniapp on the phone that the connected glasses can't run: AppIcon shows its icon faded. */
const greyed = (row: Row): boolean => row.kind === "installed" && !row.app.compatibility?.isCompatible

/**
 * Addresses of listed miniapps the directory has answered with, kept for the app's life: a row shows its address from
 * the first frame instead of growing a line when the directory answers.
 */
const knownAddresses = new Map<string, string>()
/** The directory's whole listing, as the one read below answered it: what search shows before anything is typed. */
let wholeListing: DirectoryMiniapp[] = []
const remember = (miniapps: DirectoryMiniapp[]) => {
  for (const listing of miniapps) knownAddresses.set(listing.packageName, miniappAddress(listing.url))
}

/**
 * Reads the whole listing once, so every row has its address the moment search opens. Home's bar asks first, long
 * before anyone taps it. Answers how many addresses are known, for a list to follow.
 */
function useKnownAddresses(): number {
  const [known, setKnown] = useState(knownAddresses.size)
  useEffect(() => {
    const directoryUrl = deploymentStore.getActive().manifest.artifacts.directoryUrl
    if (!directoryUrl || knownAddresses.size > 0) return
    const controller = new AbortController()
    searchMiniappDirectory(directoryUrl, {limit: 50, signal: controller.signal})
      .then((page) => {
        remember(page.miniapps)
        wholeListing = page.miniapps
        setKnown(knownAddresses.size)
      })
      .catch((error) => {
        if (!controller.signal.aborted) console.warn("HomeSearch: couldn't read the directory", error)
      })
    return () => controller.abort()
  }, [])
  return known
}

/** Longest the way back holds the window's size for a keyboard that never reports it has gone. */
const KEYBOARD_HIDE_CAP_MS = 800
let restoringInputMode: (() => void) | null = null
/** Lets the window resize for the keyboard again once it has gone, and not before: Home mustn't move under it. */
function restoreInputModeOnceKeyboardHides() {
  restoringInputMode?.()
  const hidden = Keyboard.addListener("keyboardDidHide", () => finish())
  const cap = setTimeout(() => finish(), KEYBOARD_HIDE_CAP_MS)
  const stop = () => {
    hidden.remove()
    clearTimeout(cap)
    restoringInputMode = null
  }
  const finish = () => {
    stop()
    KeyboardController.setDefaultMode()
  }
  restoringInputMode = stop
}

/** Whether what was typed starts the name or one of its words: "tr" finds Translation, not every Mentra miniapp. */
const nameMatches = (name: string, needle: string): boolean => {
  const lower = name.toLowerCase()
  return lower.startsWith(needle) || lower.split(/\s+/).some((word) => word.startsWith(needle))
}

/** Words a person typed that read as an address rather than a name: a scheme or a dotted host, with no spaces. */
const looksLikeAddress = (text: string): boolean =>
  /^\S+$/.test(text) && (/^https?:\/\//i.test(text) || /\.[a-z]{2,}/i.test(text))

/**
 * Search, over Home: the bar moves to the top and the person's miniapps list under it. Typing narrows them and adds
 * the directory's listed miniapps, each with its address. Tapping one opens it; one the phone doesn't have yet
 * downloads behind its own opening screen, so there is nothing to install first. An address opens the miniapp there.
 * `fromY` is where Home's bar was on screen, and `top` where the bar ends up. Home's More tile opens it the same way, to
 * the whole list, without the keyboard over it (`browse`). `inset` is how far Home's block starts from each side on a
 * wide window: the bar and the list stay in that block.
 */
export function HomeSearch({
  fromY,
  top,
  inset = 0,
  onClose,
  onOpenApp,
  browse = false,
}: {
  fromY: number
  top: number
  inset?: number
  onClose: () => void
  onOpenApp: (app: ClientApp) => Promise<boolean>
  /** Opened to look through every miniapp rather than to type: the keyboard stays down until the field is tapped. */
  browse?: boolean
}) {
  const {theme} = useAppTheme()
  const input = useRef<ComponentRef<typeof TextInput>>(null)
  const [query, setQuery] = useState("")
  const [listed, setListed] = useState<DirectoryMiniapp[]>([])
  // The directory didn't answer the last search: the list is only what the phone has.
  const [unreachable, setUnreachable] = useState(false)
  const apps = useForegroundApps()
  const progress = useSharedValue(0)
  const closing = useRef(false)

  useEffect(() => {
    progress.value = withTiming(1, {duration: 340, easing: EASING})
    if (browse) return
    const focus = setTimeout(() => input.current?.focus(), 60)
    return () => clearTimeout(focus)
  }, [progress, browse])

  // Leaving search the way back (its arrow, back or the back gesture): the open in reverse, at 1.5x its old pace. The
  // keyboard slides away over the screen, so the window keeps its size until it has gone and nothing jumps.
  const close = useCallback(() => {
    if (closing.current) return
    closing.current = true
    if (Platform.OS === "android" && KeyboardController.isVisible()) {
      KeyboardController.setInputMode(AndroidSoftInputModes.SOFT_INPUT_ADJUST_NOTHING)
      restoreInputModeOnceKeyboardHides()
    }
    Keyboard.dismiss()
    // On the UI thread, a frame at a time: no frame of the slide is skipped, however late Android delivers them.
    scheduleOnUI(() => {
      "worklet"
      cancelAnimation(progress)
      const from = progress.value
      let elapsed = 0
      let last = -1
      const step = (now: number) => {
        if (last >= 0) elapsed += Math.min(now - last, CLOSE_MAX_STEP_MS)
        last = now
        const t = Math.min(elapsed / CLOSE_MS, 1)
        progress.value = from * (1 - CLOSE_EASING(t))
        if (t < 1) requestAnimationFrame(step)
        else scheduleOnRN(onClose)
      }
      requestAnimationFrame(step)
    })
  }, [onClose, progress])

  // Opening a miniapp from here: it zooms out of its row over search as it is, and search is gone, unseen, once it
  // covers the screen. Home never shows in between. An open that doesn't happen leaves the person in search.
  const waitingForKeyboard = useSharedValue(false)
  const keyboardGone = useRef<(() => void) | null>(null)
  const releaseKeyboardWait = useCallback(() => {
    keyboardGone.current?.()
    keyboardGone.current = null
  }, [])
  useGenericKeyboardHandler(
    {
      onMove: (event) => {
        "worklet"
        if (!waitingForKeyboard.value || event.progress > KEYBOARD_NEARLY_GONE) return
        waitingForKeyboard.value = false
        scheduleOnRN(releaseKeyboardWait)
      },
      onEnd: () => {
        "worklet"
        if (!waitingForKeyboard.value) return
        waitingForKeyboard.value = false
        scheduleOnRN(releaseKeyboardWait)
      },
    },
    [releaseKeyboardWait],
  )

  const leave = useCallback(
    (open: () => Promise<boolean | string>) => {
      if (closing.current) return
      closing.current = true
      // The keyboard leaving resizes the window, and Android holds every frame of the zoom until the app has redrawn
      // at each new size: the zoom stalls, then jumps. While the miniapp opens over search the window
      // keeps its size; the keyboard just slides away over it.
      restoringInputMode?.()
      if (Platform.OS === "android") KeyboardController.setInputMode(AndroidSoftInputModes.SOFT_INPUT_ADJUST_NOTHING)
      // The keyboard goes first, and nothing else moves until it has: the miniapp's screen waits for it (at most a
      // moment, should its "hidden" never come) while the open's work starts now.
      if (KeyboardController.isVisible()) {
        // Followed frame by frame on the UI thread, so the screen comes the moment the keyboard is (nearly) down; its
        // "hidden" event comes about 100 ms late. The cap is for a keyboard that never reports.
        const gone = new Promise<void>((resolve) => {
          keyboardGone.current = resolve
        })
        waitingForKeyboard.value = true
        holdOpensUntil(Promise.race([gone, new Promise((resolve) => setTimeout(resolve, KEYBOARD_GONE_MS))]))
        Keyboard.dismiss()
      } else Keyboard.dismiss()
      open()
        .then((outcome) => {
          if (outcome === true || outcome === "opened" || outcome === "installed") setTimeout(onClose, 450)
          else {
            closing.current = false
            setChosen(null)
            if (Platform.OS === "android") KeyboardController.setDefaultMode()
          }
        })
        .catch(() => {
          closing.current = false
          setChosen(null)
        })
    },
    [onClose],
  )

  // The list runs under the keyboard: room for it at the end lets every row scroll out from under it, so a short
  // list still scrolls (which also puts the keyboard away). Kept at the tallest keyboard seen, so nothing jumps.
  const [keyboardRoom, setKeyboardRoom] = useState(0)
  useEffect(() => {
    const shown = Keyboard.addListener("keyboardDidShow", (event) =>
      setKeyboardRoom((room) => Math.max(room, event.endCoordinates.height)),
    )
    return () => shown.remove()
  }, [])

  // Scrolling down the results puts the keyboard away; scrolling back up to the very top brings it back. Done here
  // rather than with keyboardDismissMode="on-drag", which goes on any drag, even a pull down at the top.
  const scrollKeyboard = useRef<ScrollKeyboard>({dismissed: false, lastY: 0})
  const byPerson = useRef(false)
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (closing.current) return
    const {contentOffset, contentSize, layoutMeasurement} = event.nativeEvent
    const action = keyboardOnScroll(scrollKeyboard.current, {
      y: contentOffset.y,
      contentHeight: contentSize.height,
      viewportHeight: layoutMeasurement.height,
      byPerson: byPerson.current,
      keyboardUp: KeyboardController.isVisible(),
    })
    if (action === "dismiss") Keyboard.dismiss()
    else if (action === "show") input.current?.focus()
  }
  const scrollStarts = () => {
    byPerson.current = true
  }
  const scrollStops = () => {
    byPerson.current = false
  }
  const dragEnds = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    // A fling carries on as momentum, which ends it; a drag let go at rest ends here.
    if (Math.abs(event.nativeEvent.velocity?.y ?? 0) < 0.01) byPerson.current = false
  }

  // The window resizes for the keyboard again once search is gone (an open from here turned that off), unless the way
  // back is still waiting for the keyboard to go.
  useEffect(
    () => () => {
      if (Platform.OS === "android" && !restoringInputMode) KeyboardController.setDefaultMode()
    },
    [],
  )

  useEffect(() => {
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      close()
      return true
    })
    return () => back.remove()
  }, [close])

  const text = query.trim()
  const addressesKnown = useKnownAddresses()
  const link = looksLikeAddress(text) ? (/^https?:\/\//i.test(text) ? text : `https://${text}`) : null
  // The miniapp a pasted link serves. Reading it also starts its download, so opening it only installs.
  const [linked, setLinked] = useState<{url: string; listing: MiniappListing} | null>(null)
  const lastLink = useRef<string | null>(null)
  const [chosen, setChosen] = useState<string | null>(null)
  useEffect(() => {
    const previous = lastLink.current
    lastLink.current = link
    if (!link) return
    let current = true
    // A paste arrives as one change: read it at once. Typing waits for a pause, so each keystroke doesn't fetch.
    const timer = setTimeout(
      () => {
        prepareMiniappLink(link)
          // Its icon is fetched before the row turns into the miniapp, so the name and the icon arrive in one frame.
          .then(async (listing) => {
            if (listing.iconUrl) {
              const icon = Image.prefetch(listing.iconUrl).catch(() => false)
              await Promise.race([icon, new Promise((resolve) => setTimeout(resolve, 400))])
            }
            if (current) setLinked({url: link, listing})
          })
          .catch(() => {})
      },
      !previous || link.length - previous.length > 8 ? 0 : 150,
    )
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [link])

  useEffect(() => {
    const directoryUrl = deploymentStore.getActive().manifest.artifacts.directoryUrl
    if (!text || !directoryUrl || looksLikeAddress(text)) {
      setListed([])
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      searchMiniappDirectory(directoryUrl, {query: text, limit: RESULT_LIMIT, signal: controller.signal})
        .then((page) => {
          remember(page.miniapps)
          setListed(page.miniapps)
          setUnreachable(false)
        })
        .catch((error) => {
          if (controller.signal.aborted) return
          console.warn("HomeSearch: couldn't search the directory", error)
          setUnreachable(true)
        })
    }, 250)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [text])

  const rows = useMemo<Row[]>(() => {
    if (link) {
      // A link shows the one thing it opens: the miniapp it serves (the phone's copy, if it has it), or the link.
      const listing = linked?.url === link ? linked.listing : null
      const installed = listing ? installedAppForLink(apps, listing) : undefined
      const address = link.replace(/^https?:\/\//i, "").replace(/\/$/, "")
      // One key for the link's row whatever it turns out to be, so it changes in place instead of being replaced.
      if (installed) return [{kind: "installed", key: `link:${link}`, name: installed.name, address, app: installed}]
      return [{kind: "link", key: `link:${link}`, name: listing?.name ?? address, address, url: link, listing}]
    }
    const needle = text.toLowerCase()
    const mine = apps.filter((app) => !needle || nameMatches(app.name ?? "", needle))
    const have = new Set(apps.map((app) => app.packageName))
    // Every listed miniapp shows before anything is typed. Once something is, the ones already read match at once and
    // the directory's own answer, which also matches descriptions, joins them when it arrives.
    const read = needle ? wholeListing.filter((listing) => nameMatches(listing.name, needle)) : wholeListing
    const readNames = new Set(read.map((listing) => listing.packageName))
    const found = [...read, ...listed.filter((listing) => !readNames.has(listing.packageName))]
    const rows: Row[] = [
      ...mine.map<Row>((app) => ({
        kind: "installed",
        key: app.packageName,
        name: app.name,
        address: needle ? (knownAddresses.get(app.packageName) ?? null) : null,
        app,
      })),
      ...found
        .filter((listing) => !have.has(listing.packageName))
        .map<Row>((listing) => ({
          kind: "listed",
          key: listing.packageName,
          name: listing.name,
          address: needle ? miniappAddress(listing.url) : null,
          listing,
        })),
    ]
    // What can be opened comes first; what the glasses can't run goes under it, each in the order it had.
    return [...rows.filter((row) => !greyed(row)), ...rows.filter(greyed)]
    // addressesKnown: the address map has filled.
  }, [apps, listed, text, addressesKnown, link, linked])

  const rowIcons = useRef(new Map<string, ComponentRef<typeof View>>())
  const openRow = (row: Row) => {
    // The chosen row stays pressed while its miniapp zooms out of it, so nothing on it changes meanwhile.
    setChosen(row.key)
    // The miniapp's screen grows out of the row's icon, as it is now: the keyboard leaving doesn't move it.
    const rect = miniappIconRect(rowIcons.current.get(row.key), ROW_ICON_RADIUS)
    if (row.kind === "installed") setMiniappZoomOrigin(row.app.packageName, {rect})
    else setMiniappZoomOrigin(LINK_ZOOM_KEY, {rect})
    if (row.kind === "installed") {
      // A miniapp opened from search takes the first place on Home.
      const {saved, keep} = useHomeAppsStore.getState()
      if (!saved.shown.includes(row.app.packageName) && row.app.packageName !== settingsPackageName) {
        keep(pickHomeApps(saved, homeCandidates(apps), getLastOpenTime, row.app.packageName))
      }
      leave(() => onOpenApp(row.app))
    } else if (row.kind === "link") {
      // A miniapp the connected glasses can't run says so here, instead of opening a screen that then closes.
      const missing = row.listing?.missingHardware ?? []
      if (missing.length > 0) {
        Keyboard.dismiss()
        setChosen(null)
        void showAlert({
          title: translate("home:hardwareIncompatible"),
          buttons: [{text: translate("common:ok"), style: "cancel"}],
          message: translate("home:hardwareIncompatibleMessage", {
            app: row.listing?.name ?? row.name,
            missing: missing.map((type) => String(type).toLowerCase()).join(", "),
          }),
        })
        return
      }
      const known = row.listing
        ? {
            name: row.listing.name,
            iconUrl: row.listing.iconUrl,
            packageName: row.listing.appId ?? row.listing.packageName,
          }
        : undefined
      leave(() => startMiniappInstallFromLink(row.url, "link", {known}))
    } else leave(() => startMiniappInstallFromLink(row.listing.url, "link"))
  }

  const submit = () => {
    if (!text) return
    if (rows.length > 0) {
      openRow(rows[0])
    }
  }

  // Home is gone before the bar crosses it, and the list arrives once the bar is nearly in place.
  const sides = useSaferAreaInsets()
  const backdropStyle = useAnimatedStyle(() => ({opacity: interpolate(progress.value, [0, 0.3], [0, 1], "clamp")}))
  const arrowStyle = useAnimatedStyle(() => ({opacity: interpolate(progress.value, [0, 0.4], [0, 1], "clamp")}))
  const restingStyle = useAnimatedStyle(() => ({opacity: interpolate(progress.value, [0, 0.4], [1, 0], "clamp")}))
  const barStyle = useAnimatedStyle(() => ({
    top: interpolate(progress.value, [0, 1], [fromY, top]),
    left: inset + interpolate(progress.value, [0, 1], [HOME_EDGE, SEARCH_EDGE]),
    right: inset + interpolate(progress.value, [0, 1], [HOME_EDGE, SEARCH_EDGE]),
  }))
  const listStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0.75, 1], [0, 1], "clamp"),
    transform: [{translateY: interpolate(progress.value, [0, 1], [14, 0])}],
  }))

  return (
    <View className="absolute inset-0" testID="home.search">
      {/* The backdrop reaches past Home's sides to the window's: under a side column's status too (iPhone Duo), which
          the Screen keeps Home's own content clear of. */}
      <Animated.View
        style={[backdropStyle, {left: -sides.left, right: -sides.right}]}
        className="absolute top-0 bottom-0 bg-primary-foreground"
      />
      <Animated.View
        style={[
          {
            position: "absolute",
            left: inset + SEARCH_EDGE,
            right: inset + SEARCH_EDGE,
            top: top + SEARCH_BAR_HEIGHT + 10,
            bottom: 0,
          },
          listStyle,
        ]}>
        <FlatList
          data={rows}
          keyExtractor={(row) => row.key}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="none"
          onScroll={onScroll}
          scrollEventThrottle={16}
          onScrollBeginDrag={scrollStarts}
          onScrollEndDrag={dragEnds}
          onMomentumScrollBegin={scrollStarts}
          onMomentumScrollEnd={scrollStops}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{paddingBottom: 24 + keyboardRoom}}
          ListEmptyComponent={
            text ? (
              <View className="bg-background rounded-2xl px-4 py-5">
                <Text
                  className="text-muted-foreground text-[15px]"
                  text={
                    unreachable
                      ? translate("home:searchUnreachable")
                      : translate("home:searchNothingFound", {query: text})
                  }
                />
              </View>
            ) : undefined
          }
          renderItem={({item, index}) => (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={item.name}
              testID={`home.search.result.${item.key}`}
              onPress={() => openRow(item)}
              className={`flex-row items-center gap-3.5 px-4 bg-background border-border ${
                index === 0 ? "rounded-t-2xl" : "border-t"
              } ${index === rows.length - 1 ? "rounded-b-2xl" : ""}`}
              style={({pressed}) => ({
                minHeight: 52,
                paddingVertical: 10,
                opacity: pressed || chosen === item.key ? 0.6 : 1,
              })}>
              {/* A link's row keeps its size and place when it turns into the miniapp: only what's in it changes. */}
              <View
                collapsable={false}
                style={{width: ROW_ICON_SIZE, height: ROW_ICON_SIZE}}
                ref={(view) => {
                  if (!view) return
                  rowIcons.current.set(item.key, view)
                  const unregister =
                    item.kind === "installed"
                      ? registerMiniappIcon(item.app.packageName, {
                          view,
                          radius: ROW_ICON_RADIUS,
                        })
                      : undefined
                  return () => {
                    unregister?.()
                    if (rowIcons.current.get(item.key) === view) rowIcons.current.delete(item.key)
                  }
                }}>
                {item.kind === "installed" ? (
                  <AppIcon
                    app={item.app}
                    style={{width: ROW_ICON_SIZE, height: ROW_ICON_SIZE, borderRadius: ROW_ICON_RADIUS}}
                    disableLoader
                  />
                ) : item.kind === "link" && !item.listing ? (
                  <Globe size={24} strokeWidth={1.8} color={theme.colors.muted_foreground} />
                ) : item.kind === "listed" ? (
                  <ListedIcon listing={item.listing} />
                ) : item.listing?.iconUrl ? (
                  <Image source={{uri: item.listing.iconUrl}} style={{width: 24, height: 24, borderRadius: 6}} />
                ) : (
                  <View className="bg-primary-foreground" style={{width: 24, height: 24, borderRadius: 6}} />
                )}
              </View>
              <View className="flex-1">
                {/* Its name and address grey with its icon, which AppIcon dims for a miniapp these glasses can't run. */}
                <Text
                  className={`${greyed(item) ? "text-muted-foreground" : "text-foreground"} text-[15px] leading-5`}
                  numberOfLines={1}
                  text={item.name}
                />
                {item.address ? (
                  <Text
                    style={{color: greyed(item) ? theme.colors.muted_foreground : LINK_COLOR, fontSize: 13}}
                    numberOfLines={1}
                    text={item.address}
                  />
                ) : null}
              </View>
              <ArrowUpLeft size={22} color={theme.colors.muted_foreground} />
            </Pressable>
          )}
        />
      </Animated.View>
      <Animated.View
        className="flex-row items-center rounded-full bg-background pl-2 pr-2"
        style={[$bar, {position: "absolute"}, barStyle]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={translate("common:back")}
          testID="home.search.close"
          hitSlop={8}
          onPress={() => close()}
          className="w-10 h-10 items-center justify-center">
          {/* Home's search icon turns into the way back, in the place it was. */}
          <Animated.View style={[{position: "absolute", left: 12}, restingStyle]}>
            <Search size={20} strokeWidth={2.2} color={theme.colors.muted_foreground} />
          </Animated.View>
          <Animated.View style={arrowStyle}>
            <ArrowLeft size={22} strokeWidth={2.2} color={theme.colors.foreground} />
          </Animated.View>
        </Pressable>
        <TextInput
          ref={input}
          value={query}
          onChangeText={setQuery}
          onFocus={() => {
            scrollKeyboard.current.dismissed = false
          }}
          onSubmitEditing={submit}
          placeholder={translate("home:searchPlaceholder")}
          placeholderTextColor={theme.colors.muted_foreground}
          selectionColor="#22c55e"
          style={{fontFamily: typography.primary.normal}}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="go"
          keyboardType="web-search"
          testID="home.search.input"
          className="flex-1 h-full text-[15px] text-foreground"
        />
        {query.length > 0 && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={translate("home:searchClear")}
            hitSlop={8}
            onPress={() => setQuery("")}
            className="w-10 h-10 items-center justify-center">
            <X size={20} strokeWidth={2.2} color={theme.colors.muted_foreground} />
          </Pressable>
        )}
        {/* Out of the row's flow: it only fades out here, and must not hold the clear button off the edge. */}
        <Animated.View
          style={[{position: "absolute", right: 14, top: 0, bottom: 0, justifyContent: "center"}, restingStyle]}
          pointerEvents="none">
          <RunningStack />
        </Animated.View>
      </Animated.View>
    </View>
  )
}

const $bar: ViewStyle = {
  height: SEARCH_BAR_HEIGHT,
  shadowColor: "#202124",
  shadowOpacity: 0.2,
  shadowRadius: 6,
  shadowOffset: {width: 0, height: 1},
  elevation: 3,
}
