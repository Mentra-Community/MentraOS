import {DeviceTypes, decideConnectButtonAction, engine, isMentraLive, SETTINGS, useSetting} from "@mentra/engine"
import {useCallback, useEffect, useRef, useState} from "react"
import {ActivityIndicator, BackHandler, Image, Pressable, View, useWindowDimensions} from "react-native"
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  interpolateColor,
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withTiming,
} from "react-native-reanimated"
import Svg, {Circle, Path, Rect} from "react-native-svg"
import {scheduleOnRN} from "react-native-worklets"

import G2ConnectionProgress from "@/components/glasses/G2ConnectionProgress"
import {Button, Icon, Text} from "@/components/ignite"
import {useBatteryLevel} from "expo-battery"
import {useSaferAreaInsets} from "@/contexts/SaferAreaContext"
import {useAppTheme} from "@/contexts/ThemeContext"
import {useEngineSnapshot} from "@/hooks/useEngineSnapshot"
import {usePairingReconnectHold} from "@/hooks/usePairingReconnectHold"
import {useSearchingState} from "@/hooks/useSearchingState"
import {translate} from "@/i18n"
import {useNavigationStore} from "@/stores/navigation"
import {cancelPairingModeConnect, connectInPairingMode, usePairingModeConnect} from "@/stores/pairingModeConnect"
import {showAlert} from "@/utils/AlertUtils"
import {loopingArcDash} from "@/utils/loopingArc"
import {
  getAr99DisplayName,
  getAr99ImageSource,
  getEvenRealitiesG1Image,
  getGlassesClosedImage,
  getGlassesImage,
  getGlassesOpenImage,
} from "@/utils/getGlassesImage"
import {checkConnectivityRequirementsUI} from "@/utils/PermissionsUtils"
import {canSetGlassesWifiNetwork} from "@/utils/wifi/glassesWifiNetwork"

/** A surface that sits on Home in dark, where a shadow does not show: the search bar, and this card. */
export const RAISED_DARK = "#26272B"
/** Fills its parent, as StyleSheet.absoluteFill did. */
const FILL = {position: "absolute", top: 0, right: 0, bottom: 0, left: 0} as const

/**
 * What Home's glasses card shows and does: which glasses, how the link is, and the one action that fits (connect,
 * cancel a connection under way, pair again, disconnect).
 */
export function useGlassesCard() {
  const {theme} = useAppTheme()
  const {push} = useNavigationStore.getState()
  // Pairing-identity read-model: none | pending (chosen, never paired) | paired.
  const identity = useEngineSnapshot(engine.pairing.identity, (onChange) => engine.pairing.onIdentity(onChange))
  const pairedModel = identity.kind === "paired" ? identity.model : ""
  const [isCheckingConnectivity, setIsCheckingConnectivity] = useState(false)
  const glassesStatus = useEngineSnapshot(engine.glasses.status, (onChange) => engine.glasses.onStatus(onChange))
  const glassesInfo = useEngineSnapshot(engine.glasses.info, (onChange) => engine.glasses.onInfo(onChange))
  const pairingReadiness = useEngineSnapshot(engine.pairing.readiness, (onChange) =>
    engine.pairing.onReadiness(onChange),
  )
  const wifiStatus = useEngineSnapshot(engine.glasses.wifi.status, (onChange) => engine.glasses.wifi.onStatus(onChange))
  const glassesConnected = glassesStatus.state === "connected"
  const glassesFullyBooted = glassesStatus.fullyBooted
  const glassesStyle = glassesInfo.style
  const color = glassesInfo.color
  const caseRemoved = glassesStatus.case.removed
  const caseBatteryLevel = glassesStatus.case.battery
  const caseOpen = glassesStatus.case.open
  const batteryLevel = glassesStatus.battery
  const charging = glassesStatus.charging
  const [projectName] = useSetting<string>(SETTINGS.project_name.key)
  const wifiConnected = wifiStatus.state === "connected"
  const searching = useEngineSnapshot(engine.pairing.scanning, (onChange) => engine.pairing.onScanning(onChange))
  const {wasSearching, nativeLinkBusy, resetSearching} = useSearchingState(searching, pairingReadiness.nativeLinkBusy)
  const pairingState = glassesStatus.pairingState
  const inPairingMode = isMentraLive(pairedModel) && !glassesConnected && pairingState?.state === "pairing_mode"
  const pairingRejected = isMentraLive(pairedModel) && !glassesConnected && pairingState?.state === "pairing_rejected"
  // The SDK publishes "normal" before CONNECTING when the pairing window ends.
  const holdReconnectAfterPairing = usePairingReconnectHold({
    inPairingMode,
    connected: glassesConnected,
    rejected: pairingRejected,
    linkBusy: searching || nativeLinkBusy,
  })
  // Cancel stops this phone's reconnect. Pairing mode on the glasses continues, but the
  // card must leave the spinner; the window itself is not a reason to keep it spinning.
  const [reconnectDismissed, setReconnectDismissed] = useState(false)
  const pairingWindowId = pairingState?.state === "pairing_mode" ? pairingState.windowId : undefined
  useEffect(() => {
    setReconnectDismissed(false)
  }, [pairingWindowId])
  // The person's own Connect glasses press in this window: the only connection made during one.
  const takeBack = usePairingModeConnect(inPairingMode ? pairingWindowId : undefined)

  const connectGlasses = async () => {
    // An explicit Connect press supersedes an earlier Cancel, so the card shows
    // the spinner and Cancel again while the connection is attempted.
    setReconnectDismissed(false)
    if (!pairedModel) {
      // A pending selection resumes its own scan (including the mid-pairing
      // window where the link is up but promotion hasn't echoed yet); only a
      // truly identity-less state starts over at model selection.
      if (identity.kind === "pending") {
        if (identity.model === DeviceTypes.AR99) {
          push("/pairing/select-glasses-model", {transition: "simple_push"})
        } else {
          push("/pairing/scan", {deviceModel: identity.model})
        }
      } else {
        push("/pairing/select-glasses-model", {transition: "simple_push"})
      }
      return
    }

    try {
      const requirementsCheck = await checkConnectivityRequirementsUI()

      if (!requirementsCheck) {
        return
      }
      // A `paired` identity snapshot does not imply a native device to connect
      // to (the settings echo can outlive the native pairing). Without a
      // native default device, connectDefault() throws — route back into
      // pairing for the already-selected model instead of erroring. Fail open
      // on a read error: connectDefault()'s catch is the pre-guard behavior.
      if (!(await engine.glasses.hasDefaultDevice().catch(() => true))) {
        if (pairedModel === DeviceTypes.AR99) {
          push("/pairing/select-glasses-model", {transition: "simple_push"})
        } else {
          push("/pairing/scan", {deviceModel: pairedModel})
        }
        return
      }
      if (inPairingMode && pairingWindowId !== undefined) await connectInPairingMode(pairingWindowId)
      else await engine.glasses.connectDefault()
    } catch (error) {
      console.error("connect to glasses error:", error)
      showAlert("Connection Error", "Failed to connect to glasses. Please try again.", [{text: "OK"}])
    }
  }

  const handleConnectOrDisconnect = async () => {
    const action = decideConnectButtonAction({
      hasDefaultWearable: !!pairedModel,
      busy: searching || nativeLinkBusy || inPairingMode || holdReconnectAfterPairing,
    })
    if (action === "cancel") {
      cancelPairingModeConnect()
      await engine.glasses.disconnect()
      setIsCheckingConnectivity(false)
      resetSearching()
      setReconnectDismissed(true)
    } else {
      await connectGlasses()
    }
  }

  // The card body's model name/image: the paired model, or the pending one in
  // the mid-relay window right after a promotion, when the BLE link is up but
  // the save_setting echoes are still landing. Home renders this card for a
  // pending selection only while the glasses are connected.
  const displayModel = pairedModel || (identity.kind === "pending" ? identity.model : "")
  const displayName = displayModel === DeviceTypes.AR99 ? getAr99DisplayName(projectName) : displayModel

  const getCurrentGlassesImage = () => {
    let image = displayModel === DeviceTypes.AR99 ? getAr99ImageSource(projectName) : getGlassesImage(displayModel)

    if (displayModel === DeviceTypes.G1) {
      let state = "folded"
      if (!caseRemoved) {
        state = caseOpen ? "case_open" : "case_close"
      }
      return getEvenRealitiesG1Image(glassesStyle, color, state, "l", theme.isDark, caseBatteryLevel)
    }

    if (!caseRemoved) {
      image = caseOpen ? getGlassesOpenImage(displayModel) : getGlassesClosedImage(displayModel)
    }

    return image
  }

  // The SDK makes no automatic connection while the glasses are in pairing mode: the card offers
  // Connect glasses right away, which takes the glasses back from their pairing window. The
  // pairing watch scan is not a connect attempt, so it must not bring the spinner back. The
  // person's own press is one, and keeps the spinner until it ends: Connect glasses must not come
  // back while their attempt is still connecting. Keep the reconnecting card for a moment after
  // the window ends so "Connect glasses" does not flash before the reconnect starts, unless the
  // user pressed Cancel.
  const userStoppedReconnect = reconnectDismissed && holdReconnectAfterPairing
  const linkBusy = nativeLinkBusy && (!inPairingMode || takeBack.requested)
  let isSearching =
    !userStoppedReconnect &&
    (searching || isCheckingConnectivity || wasSearching || takeBack.starting || linkBusy || holdReconnectAfterPairing)
  const openSettings = () => push("/miniapps/settings/main", {transition: "simple_push"})
  const ready = glassesConnected && glassesFullyBooted && !isSearching

  return {
    identity,
    simulated: pairedModel.includes(DeviceTypes.SIMULATED),
    pairedModel,
    displayName,
    image: getCurrentGlassesImage(),
    ready,
    isSearching,
    pairingRejected,
    missingArm: glassesStatus.g2MissingArm,
    battery: batteryLevel,
    charging,
    canSetWifi: canSetGlassesWifiNetwork(displayModel),
    wifiConnected,
    connectGlasses,
    cancelConnect: handleConnectOrDisconnect,
    openSettings,
  }
}

/** Whether the person has glasses: paired, or chosen and connected. */
const hasGlasses = (card: ReturnType<typeof useGlassesCard>): boolean =>
  card.identity.kind === "paired" || (card.identity.kind === "pending" && card.ready)

/**
 * The phone is reconnecting to the person's glasses: what Home's ring shows by going round in gray, and a miniapp's
 * capsule by going round in gray with the glasses' crossed-out icon.
 */
export function useGlassesReconnecting(): boolean {
  return glassesReconnecting(useGlassesCard())
}

const glassesReconnecting = (card: ReturnType<typeof useGlassesCard>): boolean =>
  card.isSearching && !card.simulated && hasGlasses(card)

/** How faded the status row's Bluetooth, Wi-Fi and battery are while the glasses aren't connected: all alike. */
const GREYED = 0.45

/** Green down to 40%, orange under it, red under 15%: the ring on Home and the battery in the card always match. */
export const batteryColor = (level: number): string => (level < 15 ? "#ef4444" : level < 40 ? "#f97316" : "#22c55e")

/** How much of the battery's 21.4-wide inside is filled: in proportion to the level, never less than a sliver. */
export const batteryFillWidth = (level: number): number =>
  Math.max(3.2, (21.4 * Math.min(100, Math.max(0, level))) / 100)

/** The battery, filled to its level; with no level (glasses not connected) only its outline. While charging, a bolt
 * across it, cut out of the fill by the background's color. */
const BatteryGlyph = ({
  level,
  outline,
  charging = false,
  knockout,
}: {
  level: number | null
  outline: string
  charging?: boolean
  knockout?: string
}) => (
  <Svg width={31} height={15} viewBox="0 0 31 15" fill="none">
    <Rect
      x={0.75}
      y={0.75}
      width={25.5}
      height={13.5}
      rx={4.2}
      stroke={outline}
      strokeOpacity={0.38}
      strokeWidth={1.5}
    />
    {level !== null && (
      <Rect x={2.8} y={2.8} width={batteryFillWidth(level)} height={9.4} rx={2.4} fill={batteryColor(level)} />
    )}
    <Path d="M28.3 5v5c1.1-.4 1.9-1.4 1.9-2.5S29.4 5.4 28.3 5z" fill={outline} fillOpacity={0.42} />
    {charging && (
      <Path
        testID="home.glasses.charging"
        d="M14.9 1.9 9.4 8.4h3.7l-1.2 4.7 5.6-6.6h-3.8z"
        fill={outline}
        stroke={knockout}
        strokeWidth={knockout ? 1.1 : 0}
        strokeLinejoin="round"
      />
    )}
  </Svg>
)

const RING = 54
const DISC = 44
/** How far past the ring a tap still opens the card. */
const RING_SLOP = 12
const RING_RADIUS = 25.5
const RING_LENGTH = 2 * Math.PI * RING_RADIUS
/** While the glasses reconnect, a gray arc this much of the ring goes round it, once in this long. */
const RECONNECT_ARC = 0.28
const RECONNECT_TURN_MS = 1100
const AnimatedCircle = Animated.createAnimatedComponent(Circle)
const IMAGE_WIDTH = 150
const IMAGE_HEIGHT = 66
const IMAGE_TOP = 14
const CONTENT_TOP = IMAGE_TOP + IMAGE_HEIGHT + 2
const OPEN_MS = 420
const CLOSE_MS = 280
const EASING = Easing.bezier(0.3, 0.8, 0.25, 1)
/** How far into the card's growth its contents start to show, and how much smaller, toward the ring, they start. */
const CONTENTS_FROM = 0.6
/** The glasses' row: its button fits its longest label ("Disconnect", or a spinner and "Cancel"), and the battery's
 * percent fits "100%", so the row keeps its layout in every state. */
const STATUS_BUTTON_WIDTH = 116
const PERCENT_WIDTH = 38
const CONTENTS_SHRINK = 0.12

/** A phone, for Phone Mode: a body with its screen, the speaker slot at the top and the home bar at the bottom. */
const PhoneGlyph = ({color, screen}: {color: string; screen: string}) => (
  <Svg width={17} height={28} viewBox="0 0 17 28" fill="none">
    <Rect x={0.5} y={0.5} width={16} height={27} rx={4} fill={color} />
    <Rect x={2} y={2} width={13} height={24} rx={2.6} fill={screen} />
    <Rect x={6} y={3.4} width={5} height={1.6} rx={0.8} fill={color} />
    <Rect x={5.5} y={23.2} width={6} height={1.2} rx={0.6} fill={color} opacity={0.55} />
  </Svg>
)

/** The controller paired with the glasses, as one line of their card. */
const ControllerRow = () => {
  const {theme} = useAppTheme()
  const {push} = useNavigationStore.getState()
  const [defaultController] = useSetting(SETTINGS.default_controller.key)
  const status = useEngineSnapshot(engine.glasses.controller.status, (onChange) =>
    engine.glasses.controller.onStatus(onChange),
  )
  const searching = useEngineSnapshot(engine.pairing.scanningController, (onChange) =>
    engine.pairing.onScanningController(onChange),
  )
  if (!defaultController) return null
  const connected = status.connected && status.fullyBooted
  const toggle = async () => {
    if (searching) await engine.glasses.controller.disconnect()
    else await engine.glasses.controller.connectDefault()
  }
  return (
    <View className="flex-row items-center gap-3 px-6 pt-3 mt-3 border-t border-border">
      <Pressable
        accessibilityRole="button"
        className="flex-row items-center gap-3 flex-1"
        onPress={() => push("/miniapps/settings/controller", {transition: "simple_push"})}>
        <Icon
          name={connected ? "bluetooth" : "bluetooth-off"}
          size={20}
          color={connected ? theme.colors.foreground : theme.colors.muted_foreground}
        />
        <Text
          className="text-foreground text-sm font-medium shrink"
          numberOfLines={1}
          text={String(defaultController)}
        />
        {connected && status.battery !== -1 && (
          <>
            <BatteryGlyph level={status.battery} outline={theme.colors.foreground} />
            <Text className="text-muted-foreground text-sm -ml-1.5" text={`${status.battery}%`} />
          </>
        )}
      </Pressable>
      {!connected && (
        <Button
          compact
          flex={false}
          preset="alternate"
          onPress={toggle}
          tx={searching ? "common:cancel" : "home:connectRing"}
        />
      )}
    </View>
  )
}

/**
 * The glasses on Home: a small ring in the top right corner, whose arc is their battery, that grows into a card with
 * their name, link, Wi-Fi and battery and the one action that fits. The ✕ that closes the card sits where the ring
 * was. `top` is where the ring starts and `edge` its distance from the right side of the screen.
 */
export const GlassesStatus = ({
  top = 0,
  edge = 24,
  defaultOpen = false,
  suspended = false,
  onOpenBottom,
}: {
  top?: number
  edge?: number
  defaultOpen?: boolean
  /** Something else has the screen (search): an open card closes. */
  suspended?: boolean
  /** Told where the open card's lower edge is, so the page below can always sit clear of it. */
  onOpenBottom?: (y: number) => void
}) => {
  const {theme} = useAppTheme()
  // The dimming behind the open card covers the whole screen, the system's side column too (iPhone Duo folded), not
  // only Home's own area inside it.
  const insets = useSaferAreaInsets()
  // The card spans the area Home gives it, measured: the window's width is not always the app's (on iPhone Duo folded,
  // the system's column takes part of the window).
  const {width: windowWidth} = useWindowDimensions()
  const [areaWidth, setAreaWidth] = useState(windowWidth)
  const card = useGlassesCard()
  const [open, setOpen] = useState(defaultOpen)
  // The card's contents stay mounted until it has closed, so they can fade out.
  const [mounted, setMounted] = useState(defaultOpen)
  const [contentHeight, setContentHeight] = useState(96)
  const progress = useSharedValue(defaultOpen ? 1 : 0)
  const ring = useSharedValue(defaultOpen ? 0 : 1)
  const closing = useSharedValue(0)

  const noGlasses = !hasGlasses(card)
  // The card grows left and down from the ring: the ring's own top and right edges are the card's.
  const cardWidth = areaWidth - edge * 2
  const cardHeight = CONTENT_TOP + contentHeight + 12

  // The open card's height is known while it is closed too (its contents stay laid out, hidden), so the page can be
  // laid out once, clear of it, and nothing on it moves as the card opens.
  useEffect(() => {
    onOpenBottom?.(top + cardHeight)
  }, [onOpenBottom, top, cardHeight])

  const unmount = useCallback(() => setMounted(false), [])
  const show = () => {
    setMounted(true)
    setOpen(true)
    closing.value = 0
    // The ring fades as the card grows out of it; the contents follow the card's own progress.
    ring.value = withTiming(0, {duration: 160, easing: Easing.out(Easing.quad)})
    progress.value = withTiming(1, {duration: OPEN_MS, easing: EASING})
  }
  const hide = () => {
    setOpen(false)
    closing.value = 1
    // The ring returns once the card is a circle again.
    progress.value = withTiming(0, {duration: CLOSE_MS, easing: EASING}, (finished) => {
      if (finished) scheduleOnRN(unmount)
    })
    ring.value = withDelay(CLOSE_MS * 0.45, withTiming(1, {duration: 260, easing: Easing.out(Easing.quad)}))
  }

  // Android's back button closes the card, and so does search taking the screen.
  const hideRef = useRef(hide)
  hideRef.current = hide
  useEffect(() => {
    if (!open) return
    if (suspended) {
      hideRef.current()
      return
    }
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      hideRef.current()
      return true
    })
    return () => back.remove()
  }, [open, suspended])

  const discColor = theme.colors.primary_foreground
  // In dark the page is the background colour too, so the card is a shade lighter to stand off it.
  const cardColor = theme.isDark ? RAISED_DARK : theme.colors.background
  const cardStyle = useAnimatedStyle(() => ({
    right: interpolate(progress.value, [0, 1], [edge + (RING - DISC) / 2, edge]),
    top: interpolate(progress.value, [0, 1], [top + (RING - DISC) / 2, top]),
    width: interpolate(progress.value, [0, 1], [DISC, cardWidth]),
    height: interpolate(progress.value, [0, 1], [DISC, cardHeight]),
    borderRadius: interpolate(progress.value, [0, 1], [DISC / 2, 28]),
    backgroundColor: interpolateColor(progress.value, [0, 1], [discColor, cardColor]),
    shadowOpacity: progress.value * 0.18,
    elevation: progress.value * 12,
  }))
  const imageStyle = useAnimatedStyle(() => ({
    right: interpolate(progress.value, [0, 1], [3, (cardWidth - IMAGE_WIDTH) / 2]),
    top: interpolate(progress.value, [0, 1], [3, IMAGE_TOP]),
    width: interpolate(progress.value, [0, 1], [DISC - 6, IMAGE_WIDTH]),
    height: interpolate(progress.value, [0, 1], [DISC - 6, IMAGE_HEIGHT]),
  }))
  // The contents come in with the card as one movement. The card grows from the ring at the top right toward the left
  // and down; they grow with it from that same corner, so each one comes from the top right and settles down and to the
  // left into its place while they fade up, and nothing ever runs past the card's right edge. Closing runs the same
  // path back, toward the ring.
  const contentsStyle = useAnimatedStyle(() => {
    const away = interpolate(progress.value, [CONTENTS_FROM, 1], [1, 0], "clamp")
    return {
      opacity: 1 - away,
      transform: [{scale: 1 - away * CONTENTS_SHRINK}],
    }
  })
  const closeStyle = useAnimatedStyle(() => {
    const shown = interpolate(progress.value, closing.value ? [0.7, 1] : [0.35, 0.9], [0, 1], "clamp")
    return {opacity: shown, transform: [{rotate: `${interpolate(shown, [0, 1], [-90, 0])}deg`}]}
  })
  const phoneStyle = useAnimatedStyle(() => ({transform: [{scale: interpolate(progress.value, [0, 1], [1, 2.2])}]}))
  const ringStyle = useAnimatedStyle(() => ({opacity: ring.value}))
  // While the glasses reconnect, a gray arc goes round the ring in place of their battery.
  const reconnecting = glassesReconnecting(card)
  const spin = useSharedValue(0)
  useEffect(() => {
    if (!reconnecting) {
      cancelAnimation(spin)
      spin.value = 0
      return
    }
    spin.value = 0
    spin.value = withRepeat(withTiming(1, {duration: RECONNECT_TURN_MS, easing: Easing.linear}), -1)
    return () => cancelAnimation(spin)
  }, [reconnecting, spin])
  // The arc travels along the circle by its stroke's offset, starting at the top. Only the drawing changes: a view
  // turning on screen would change its accessibility tree every frame, and Android's screen readers and its
  // uiautomator would never find the screen still.
  const arcProps = useAnimatedProps(() => ({strokeDashoffset: RING_LENGTH * (0.25 - spin.value)}))
  const scrimStyle = useAnimatedStyle(() => ({opacity: progress.value * 0.22}))

  // In Phone Mode the phone is the glasses, so the battery shown is its own.
  const phoneLevel = useBatteryLevel()
  const level = card.simulated ? (phoneLevel >= 0 ? Math.round(phoneLevel * 100) : -1) : card.battery
  const showLevel = (card.ready || card.simulated) && level !== -1
  // What the closed ring is called: in Phone Mode it shows the phone, not glasses, so it says so ("Phone mode, 80%"),
  // and only real glasses read "Glasses, 80%".
  const ringLabel = card.simulated ? translate("onboarding:phoneMode") : translate("home:glasses")
  // What the closed ring says after its name. Always a text: Android only rewrites the spoken label when the value
  // has one, so a value that went away would leave "Glasses, 99%" read out after the glasses disconnect.
  const ringValue = showLevel
    ? `${level}%`
    : translate(
        card.ready || card.simulated
          ? "connection:connected"
          : card.isSearching
            ? "connection:connecting"
            : "connection:disconnected",
      )
  const muted = theme.colors.muted_foreground

  // The glasses' row keeps one layout in every state, so nothing in it moves as they connect and disconnect: the same
  // icons in the same places, greyed while the glasses aren't connected, and one outlined button of a fixed width
  // whose label changes in place.
  const action = () => {
    let label: string
    let a11yLabel: string | undefined
    let onPress: () => void
    if (card.pairingRejected) {
      label = translate("home:pairAgain")
      onPress = () => useNavigationStore.getState().push("/pairing/prep", {deviceModel: card.pairedModel})
    } else if (card.isSearching) {
      label = translate("common:cancel")
      onPress = card.cancelConnect
    } else if (card.ready) {
      label = translate("connection:disconnect")
      onPress = () => void engine.glasses.disconnect()
    } else {
      // "Connect" fits the button; screen readers, and the routines that press it, still hear "Connect glasses".
      label = translate("common:connect")
      a11yLabel = translate("home:connectGlasses")
      onPress = card.connectGlasses
    }
    return (
      <Button
        compact
        flex={false}
        preset="alternate"
        accessibilityLabel={a11yLabel ?? label}
        onPress={onPress}
        style={{width: STATUS_BUTTON_WIDTH, paddingHorizontal: 10}}>
        <View className="flex-row items-center justify-center gap-1.5">
          {card.isSearching && !card.pairingRejected && (
            <ActivityIndicator size="small" color={theme.colors.foreground} />
          )}
          <Text
            className="text-secondary-foreground"
            style={{fontSize: 14, fontWeight: "500"}}
            numberOfLines={1}
            adjustsFontSizeToFit
            text={label}
          />
        </View>
      </Button>
    )
  }

  const contentsBody = () => {
    if (noGlasses) {
      // No glasses, where Phone Mode isn't allowed (elsewhere a phone without glasses is in Phone Mode): one way on.
      return (
        <>
          <Text className="font-semibold text-foreground text-center text-[17px]" tx="home:noGlasses" />
          <View className="flex-row items-center justify-center px-6 pt-4">
            <Button
              compact
              flex={false}
              preset="primary"
              tx="home:pairGlasses"
              onPress={() =>
                useNavigationStore.getState().push("/pairing/select-glasses-model", {transition: "simple_push"})
              }
            />
          </View>
        </>
      )
    }
    if (card.simulated) {
      // Phone Mode: the phone stands in for glasses. The same card, with what the glasses would show under it.
      return (
        <>
          <Pressable accessibilityRole="button" onPress={card.openSettings} onAccessibilityTap={card.openSettings}>
            <Text className="font-semibold text-foreground text-center text-[17px]" tx="onboarding:phoneMode" />
          </Pressable>
          <View className="flex-row items-center justify-center gap-3 px-12 pt-4">
            {showLevel && (
              <View className="flex-row items-center gap-1.5">
                <BatteryGlyph level={level} outline={theme.colors.foreground} />
                <Text className="text-secondary-foreground text-sm font-medium" text={`${level}%`} />
              </View>
            )}
            <Button
              compact
              flex={false}
              preset="primary"
              tx="home:pairGlasses"
              onPress={() =>
                useNavigationStore.getState().push("/pairing/select-glasses-model", {transition: "simple_push"})
              }
            />
          </View>
        </>
      )
    }
    return (
      <>
        <Pressable accessibilityRole="button" onPress={card.openSettings} onAccessibilityTap={card.openSettings}>
          <Text className="font-semibold text-foreground text-center text-[17px]" text={card.displayName} />
        </Pressable>
        {card.pairingRejected && (
          <View className="px-6 pt-2">
            <Text className="font-semibold text-secondary-foreground text-center" tx="home:connectedToAnotherPhone" />
          </View>
        )}
        {!card.ready && <G2ConnectionProgress missingArm={card.missingArm} />}
        <View className="flex-row items-center justify-center gap-3 px-6 pt-4">
          <View style={{opacity: card.ready ? 1 : GREYED}}>
            <Icon name="bluetooth" size={22} color={theme.colors.foreground} />
          </View>
          {card.canSetWifi && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={translate("wifi:wifi")}
              disabled={!card.ready}
              style={{opacity: card.ready ? 1 : GREYED}}
              hitSlop={10}
              onPress={() => useNavigationStore.getState().push("/wifi/scan", {transition: "simple_push"})}>
              <Icon
                name={card.ready && !card.wifiConnected ? "wifi-off" : "wifi"}
                size={22}
                color={theme.colors.foreground}
              />
            </Pressable>
          )}
          <View className="flex-row items-center gap-1.5" style={{opacity: showLevel ? 1 : GREYED}}>
            <BatteryGlyph
              level={showLevel ? level : null}
              outline={theme.colors.foreground}
              charging={showLevel && card.charging}
              knockout={theme.colors.background}
            />
            <Text
              className="text-secondary-foreground text-sm font-medium"
              style={{width: PERCENT_WIDTH, fontVariant: ["tabular-nums"]}}
              numberOfLines={1}
              adjustsFontSizeToFit
              text={showLevel ? `${level}%` : "–%"}
            />
          </View>
          {action()}
        </View>
        <ControllerRow />
      </>
    )
  }

  return (
    <View
      style={FILL}
      pointerEvents="box-none"
      testID="home.glasses.area"
      onLayout={(event) => setAreaWidth(Math.round(event.nativeEvent.layout.width))}>
      {mounted && (
        <Animated.View
          style={[FILL, {left: -insets.left, right: -insets.right, backgroundColor: "#14161a"}, scrimStyle]}>
          <Pressable style={FILL} accessibilityLabel={translate("common:close")} onPress={hide} disabled={!open} />
        </Animated.View>
      )}
      <Animated.View
        style={[
          {
            position: "absolute",
            overflow: "hidden",
            shadowColor: "#000",
            shadowRadius: 20,
            shadowOffset: {width: 0, height: 10},
          },
          cardStyle,
        ]}>
        {card.simulated && (
          // Phone Mode's phone is its glasses: tapping it in the open card opens settings, as the glasses' picture does.
          <Animated.View style={[{position: "absolute"}, imageStyle]}>
            <Pressable
              style={{flex: 1, alignItems: "center", justifyContent: "center"}}
              accessible={open}
              accessibilityRole="button"
              accessibilityLabel={open ? translate("home:glassesSettings") : translate("home:glasses")}
              testID="home.phone"
              onPress={!open ? show : card.openSettings}>
              <Animated.View style={phoneStyle}>
                <PhoneGlyph color={theme.colors.foreground} screen={theme.colors.background} />
              </Animated.View>
            </Pressable>
          </Animated.View>
        )}
        {noGlasses && (
          // No glasses: a plain outline, not a picture of a model, so no glasses that were unpaired linger here.
          <Animated.View
            pointerEvents="none"
            style={[{position: "absolute", alignItems: "center", justifyContent: "center"}, imageStyle]}>
            <Animated.View style={phoneStyle}>
              <Icon name="glasses" size={24} color={muted} />
            </Animated.View>
          </Animated.View>
        )}
        {!card.simulated && !noGlasses && (
          <Animated.View style={[{position: "absolute"}, imageStyle]}>
            <Pressable
              style={{flex: 1}}
              accessible={open}
              accessibilityRole="button"
              accessibilityLabel={open ? translate("home:glassesSettings") : translate("home:glasses")}
              testID="home.glasses"
              onPress={!open ? show : card.openSettings}>
              <Image
                source={card.image}
                style={{width: "100%", height: "100%", resizeMode: "contain", opacity: card.ready ? 1 : 0.35}}
              />
            </Pressable>
          </Animated.View>
        )}
        {/* Always laid out, so the open card's height is known before it opens; hidden until it does. */}
        <Animated.View
          style={[
            {position: "absolute", right: 0, width: cardWidth, top: CONTENT_TOP, transformOrigin: "right top"},
            contentsStyle,
          ]}
          testID="home.glasses.contents"
          onLayout={(event) => setContentHeight(Math.ceil(event.nativeEvent.layout.height))}
          pointerEvents={open ? "auto" : "none"}
          accessibilityElementsHidden={!open}
          importantForAccessibility={open ? "auto" : "no-hide-descendants"}>
          {contentsBody()}
        </Animated.View>
      </Animated.View>
      <Animated.View
        pointerEvents="none"
        style={[{position: "absolute", right: edge, top, width: RING, height: RING}, ringStyle]}>
        <Svg width={RING} height={RING} viewBox="0 0 54 54" fill="none" style={{transform: [{rotate: "-90deg"}]}}>
          <Circle cx={27} cy={27} r={RING_RADIUS} stroke={theme.colors.border} strokeWidth={3} />
          {showLevel && (
            <Circle
              cx={27}
              cy={27}
              r={RING_RADIUS}
              stroke={batteryColor(level)}
              strokeWidth={3}
              strokeLinecap="round"
              strokeDasharray={`${(RING_LENGTH * level) / 100} ${RING_LENGTH}`}
            />
          )}
        </Svg>
        {reconnecting && (
          <Svg
            width={RING}
            height={RING}
            viewBox="0 0 54 54"
            fill="none"
            testID="home.glasses.reconnecting"
            pointerEvents="none"
            style={{position: "absolute", left: 0, top: 0}}>
            <AnimatedCircle
              cx={27}
              cy={27}
              r={RING_RADIUS}
              stroke={muted}
              strokeWidth={3}
              strokeLinecap="round"
              strokeDasharray={loopingArcDash(RING_LENGTH, RECONNECT_ARC)}
              animatedProps={arcProps}
            />
          </Svg>
        )}
        {showLevel && !card.simulated && card.charging && (
          <View
            testID="home.glasses.ring.charging"
            className="absolute bg-background rounded-full items-center justify-center"
            style={{width: 20, height: 20, left: (RING - 20) / 2, bottom: -8}}>
            <Icon name="bolt" size={13} color={batteryColor(level)} />
          </View>
        )}
        {!card.ready && !card.simulated && !reconnecting && (
          <View
            className="absolute bg-background rounded-full items-center justify-center"
            style={{width: 20, height: 20, left: (RING - 20) / 2, bottom: -8}}>
            <Icon name={noGlasses ? "plus" : "bluetooth-off"} size={13} color={muted} />
          </View>
        )}
      </Animated.View>
      {!open && (
        // The ring's touch target reaches RING_SLOP past it on every side (it is easy to just miss), without moving or
        // resizing what is drawn. Its own view, not hitSlop: Android ignores hitSlop past the small card's bounds.
        <Pressable
          style={{
            position: "absolute",
            right: edge - RING_SLOP,
            top: top - RING_SLOP,
            width: RING + RING_SLOP * 2,
            height: RING + RING_SLOP * 2,
          }}
          accessibilityRole="button"
          accessibilityLabel={ringLabel}
          accessibilityValue={{text: ringValue}}
          testID="home.glasses.open"
          onPress={show}
        />
      )}
      {mounted && (
        <Animated.View style={[{position: "absolute", right: edge, top, width: RING, height: RING}, closeStyle]}>
          <Pressable
            className="flex-1 items-center justify-center"
            accessibilityRole="button"
            accessibilityLabel={translate("common:close")}
            testID="home.glasses.close"
            disabled={!open}
            onPress={hide}>
            <Icon name="x" size={22} color={theme.colors.secondary_foreground} />
          </Pressable>
        </Animated.View>
      )}
    </View>
  )
}
