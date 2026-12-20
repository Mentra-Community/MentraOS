/* eslint-disable react-native/no-raw-text -- BodyText and PercentText are local Text wrappers. */
import React, {useEffect, useMemo, useRef} from "react"
import {
  ActivityIndicator,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native"
import {useMarkdown, type MarkedStyles, type useMarkdownHookOptions} from "react-native-marked"
import {SafeAreaView} from "react-native-safe-area-context"
import Svg, {Path, Rect} from "react-native-svg"

import type {OtaInstallPart} from "../services/OtaInstallCoordinator"
import {OTA_ERROR_ENGLISH_COPY} from "../services/OtaErrorMapping"
import {
  MINIMUM_OTA_BATTERY_LEVEL,
  useMentraLiveOta,
  type MentraLiveOtaController,
  type MentraLiveOtaError,
  type MentraLiveOtaFlowPage,
  type MentraLiveOtaState,
} from "./useMentraLiveOta"

export type {MentraLiveOtaFlowPage} from "./useMentraLiveOta"

export type MentraLiveOtaFlowTheme = {
  background: string
  border: string
  error: string
  foreground: string
  primary: string
  primaryText: string
  textDim: string
}

export type MentraLiveOtaFlowTranslate = (key: string, options?: Record<string, string>) => string

export type MentraLiveOtaFlowProps = {
  /** Display name used in update copy. */
  deviceName?: string
  /** Entry page. `progress` exists for recovery/deep-link compatibility. */
  initialPage?: MentraLiveOtaFlowPage
  /** Start the OTA-only projections. Full Engine hosts should pass false. */
  initializeRuntime?: boolean
  /** Called after the final check or when the user leaves an update, or its failure. */
  onFinished: () => void
  /** Host-owned Wi-Fi setup for glasses that do not support hotspot OTA. */
  onOpenWifiSetup: () => void
  /** Lets a host coordinate its global connection overlay with OTA progress and firmware restarts. */
  onFirmwareRestartingChange?: (restarting: boolean, progressActive: boolean) => void
  /**
   * Whether Android Back is this flow's own: on Update Failed it leaves, as Later does. A host that
   * shows other screens over the flow, such as its Wi-Fi setup, passes false while they cover it.
   */
  handlesBack?: boolean
  /** Enables the existing developer-only escape hatches. */
  allowDevSkip?: boolean
  /** Enables the existing super-mode interrupted-session escape hatch. */
  superMode?: boolean
  /** Optional host localization. Defaults to the Mentra App English OTA copy. */
  translate?: MentraLiveOtaFlowTranslate
  /** Optional host theme. Both hosts use the same layout and state machine. */
  theme?: Partial<MentraLiveOtaFlowTheme>
  style?: StyleProp<ViewStyle>
}

const DEFAULT_THEME: MentraLiveOtaFlowTheme = {
  background: "#FFFFFF",
  border: "#D7DFDA",
  error: "#C43131",
  foreground: "#0E2C1A",
  primary: "#00B869",
  primaryText: "#FFFFFF",
  textDim: "#66736B",
}

const ENGLISH_COPY: Record<string, string> = {
  "ota:downloadingToPhone": "Downloading update to phone…",
  "ota:startingGlassesHotspot": "Starting glasses hotspot…",
  "ota:connectingPhoneToGlasses": "Connecting phone to glasses…",
  "ota:connectingPhoneWifiHint": "Make sure your phone’s Wi-Fi is on.",
  "ota:startingHotspotUpdate": "Starting update…",
  "ota:transferringToGlasses": "Transferring update to glasses…",
  "ota:installingOnGlasses": "Installing update on glasses…",
  "ota:componentApk": "Glasses software",
  "ota:componentMtk": "System firmware",
  "ota:componentBes": "Bluetooth firmware",
  "ota:updateFile": "File {{current}} of {{total}} · {{component}}",
  "ota:partWaiting": "Waiting",
  "ota:partPreparing": "Getting ready…",
  "ota:partDownloadingToPhone": "To phone: {{done}}/{{total}} MB",
  "ota:partInstalling": "Installing…",
  "ota:partDone": "Done",
  "ota:partFailed": "Failed",

  "common:continue": "Continue",
  "common:done": "Done",
  "ota:checkingForUpdates": "Checking for updates",
  "ota:checkingForUpdatesMessage":
    "Connected devices will perform automatic updates. Automatic updates can be disabled in Device Settings.",
  "ota:finishingUpdate": "Finishing your update",
  "ota:checkingAdditionalUpdates": "Checking whether your glasses need any additional updates.",
  "ota:updateAvailable": "{{deviceName}} Update Available",
  "ota:batteryRequiredTitle": "Charge {{deviceName}} to Update",
  "ota:batteryRequiredMessage":
    "{{deviceName}} is currently at {{batteryLevel}}% battery. Charge it to at least {{minimumBatteryLevel}}% before updating.",
  "ota:batteryRequiredLiveUpdate": "This screen will update automatically as the battery charges.",
  "ota:updateConnectWifi": "Connect your {{deviceName}} to Wi-Fi to install the update.",
  "ota:wifiRequiredTitle": "Wi-Fi Needed for Update",
  "ota:updateSequenceMessage":
    "Your glasses may install more than one update and restart several times. Keep them nearby until finished.",
  "ota:offeredVersion": "Version {{version}}",
  "ota:updatedToVersion": "Updated to {{version}}",
  "ota:downgradeAvailable": "{{deviceName}} Version Change Required",
  "ota:downgradeDescription":
    "This app requires an earlier glasses software version. Your photos and videos will be preserved, but glasses settings will be reset and restored automatically after the change.",
  "ota:updateNow": "Update Now",
  "ota:setupWifi": "Set up Wi-Fi",
  "ota:updateLater": "Later",
  "ota:updateComplete": "Update complete",
  "ota:whatsNew": "What's new",
  "ota:upToDate": "Up to Date",
  "ota:devBuild": "Development Build",
  "ota:devBuildNoOta":
    "This mobile app is a development build, so automatic glasses updates are disabled. Use the developer settings manifest override to update them manually.",
  "ota:unsupportedModel": "Updates Not Supported Yet",
  "ota:unsupportedModelNoOta": "Updates for this glasses model are not supported in this app version yet.",
  "ota:unofficialClient": "Updates Blocked",
  "ota:unofficialClientNoOta":
    "Your glasses are running a sideloaded client, so updates are blocked. Restore the stock client to update them.",
  "ota:unofficialClientNoOtaNamed":
    "Your glasses are running a sideloaded client ({{packageName}}), so updates are blocked. Restore the stock client to update them.",
  "ota:noUpdatesAvailable": "Your glasses are running the latest version.",
  "ota:checkFailed": "Check Failed",
  "ota:checkFailedMessage": "Couldn't check for updates. Please check your connection and try again.",
  "ota:versionInfoFailedMessage":
    "Couldn't read the glasses software versions. Keep the glasses connected and try again.",
  "ota:updateInfoUnavailable": "Update Info Unavailable",
  "ota:updateInfoUnavailableMessage":
    "Update information for this version of the app is unavailable. Please check the app store for a newer version of the Mentra App.",
  "ota:downgradeDuration":
    "Changing versions can take several minutes. Keep your glasses nearby while they install and reconnect.",
  "ota:versionChangeRestarting": "Installing a different version…",
  "ota:versionChangeVerifying": "Verifying your glasses…",
  "ota:versionChangeKeepNearby": "Keep your glasses nearby and connected. They will restart on their own.",
  "ota:restartingGlasses": "Restarting {{deviceName}}…",
  "ota:restartingGlassesMessage":
    "The update is installed. Keep your glasses nearby and leave this screen open while they finish starting.",
  "ota:restartingGlassesAutomatic": "We'll continue automatically when they're ready.",
  "ota:versionChangeComplete": "Version Change Complete",
  "ota:versionChangeCompleteMessage":
    "Your glasses are now on the required version. Their settings were reset and are being restored automatically.",
  "ota:versionChangeFirmwarePassComplete": "Firmware updated",
  "ota:versionChangeFirmwarePassCompleteMessage":
    "Your glasses restarted with new firmware. One more step: they'll now continue to the required version.",
  "ota:updateFailed": "Update Failed",
  ...OTA_ERROR_ENGLISH_COPY,
}

const componentCopyKey = {
  apk: "ota:componentApk",
  mtk: "ota:componentMtk",
  bes: "ota:componentBes",
} as const

/**
 * Copy for the failed screen: the translated copy key when the failure maps to one,
 * otherwise the engine's English message (phone-side watchdog and preflight text).
 */
function failureMessage(error: MentraLiveOtaError | null, translate: MentraLiveOtaFlowTranslate): string {
  if (!error) return translate("ota:errorGeneric")
  return error.copyKey ? translate(error.copyKey) : error.message
}

function defaultTranslate(key: string, options?: Record<string, string>): string {
  let value = Object.prototype.hasOwnProperty.call(ENGLISH_COPY, key) ? ENGLISH_COPY[key] : key
  for (const [name, replacement] of Object.entries(options ?? {})) {
    value = value.replaceAll(`{{${name}}}`, replacement)
  }
  return value
}

export function MentraLiveOtaFlow({
  allowDevSkip = typeof __DEV__ !== "undefined" && __DEV__,
  deviceName = "Mentra Live",
  handlesBack = true,
  initialPage = "check",
  initializeRuntime = true,
  onFinished,
  onFirmwareRestartingChange,
  onOpenWifiSetup,
  style,
  superMode = false,
  theme,
  translate = defaultTranslate,
}: MentraLiveOtaFlowProps) {
  const colors = useMemo(() => ({...DEFAULT_THEME, ...theme}), [theme])
  const controller = useMentraLiveOta({
    allowDevSkip,
    initialPage,
    initializeRuntime,
    onFinished,
    onFirmwareRestartingChange,
    onOpenWifiSetup,
  })
  const leavesOnBack = handlesBack && controller.state.screen === "failed" && controller.state.canDismiss
  const dismissRef = useRef(controller.dismiss)
  dismissRef.current = controller.dismiss
  useEffect(() => {
    if (!leavesOnBack) return
    // Android Back leaves a failed update as its Later does; the app's host otherwise locks Back here.
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      dismissRef.current()
      return true
    })
    return () => subscription.remove()
  }, [leavesOnBack])

  return <OtaFlowFrame {...{allowDevSkip, colors, controller, deviceName, style, superMode, translate}} />
}

type OtaFlowFrameProps = {
  allowDevSkip: boolean
  colors: MentraLiveOtaFlowTheme
  controller: MentraLiveOtaController
  deviceName: string
  style?: StyleProp<ViewStyle>
  superMode: boolean
  translate: MentraLiveOtaFlowTranslate
}

const previewAction = () => {}

/** Renders the real OTA pages without mounting the runtime hook or performing any actions. */
export function MentraLiveOtaPreview({
  state,
  deviceName = "Mentra Live",
  theme,
  translate = defaultTranslate,
}: Pick<MentraLiveOtaFlowProps, "deviceName" | "theme" | "translate"> & {state: MentraLiveOtaState}) {
  return (
    <OtaFlowFrame
      allowDevSkip={false}
      colors={{...DEFAULT_THEME, ...theme}}
      controller={{
        state,
        check: previewAction,
        retryCheck: previewAction,
        install: previewAction,
        retryInstall: previewAction,
        finish: previewAction,
        dismiss: previewAction,
        discard: previewAction,
        openWifiSetup: previewAction,
      }}
      deviceName={deviceName}
      superMode={false}
      translate={translate}
    />
  )
}

function OtaFlowFrame({allowDevSkip, colors, controller, deviceName, style, superMode, translate}: OtaFlowFrameProps) {
  return (
    <SafeAreaView style={[styles.safeArea, {backgroundColor: colors.background}, style]}>
      <View style={styles.header}>
        <View />
        <MentraMark color={colors.primary} />
      </View>
      <OtaFlowContent
        allowDevSkip={allowDevSkip}
        colors={colors}
        controller={controller}
        deviceName={deviceName}
        superMode={superMode}
        translate={translate}
      />
    </SafeAreaView>
  )
}

function OtaFlowContent({
  allowDevSkip,
  colors,
  controller,
  deviceName,
  superMode,
  translate,
}: {
  allowDevSkip: boolean
  colors: MentraLiveOtaFlowTheme
  controller: MentraLiveOtaController
  deviceName: string
  superMode: boolean
  translate: MentraLiveOtaFlowTranslate
}) {
  const {state} = controller

  if (state.screen === "initializing") {
    return (
      <FlowPage colors={colors} icon="download" title={translate("ota:checkingForUpdates")}>
        <ActivityIndicator size="large" color={colors.foreground} />
      </FlowPage>
    )
  }

  if (state.screen === "checking") {
    return (
      <FlowPage colors={colors} icon="download" title={translate("ota:checkingForUpdates")}>
        <BodyText colors={colors}>{translate("ota:checkingForUpdatesMessage")}</BodyText>
        <ActivityIndicator size="large" color={colors.foreground} />
      </FlowPage>
    )
  }

  if (state.screen === "battery_required") {
    return (
      <FlowPage
        actions={
          <>
            <FlowButton colors={colors} disabled label={translate("ota:updateNow")} onPress={controller.install} />
            {state.canDismiss ? (
              <FlowButton colors={colors} label={translate("ota:updateLater")} onPress={controller.finish} secondary />
            ) : null}
          </>
        }
        colors={colors}
        icon="alert"
        title={translate("ota:batteryRequiredTitle", {deviceName})}>
        <BodyText colors={colors}>
          {translate("ota:batteryRequiredMessage", {
            batteryLevel: String(state.batteryLevel),
            deviceName,
            minimumBatteryLevel: String(MINIMUM_OTA_BATTERY_LEVEL),
          })}
        </BodyText>
        <BodyText colors={colors}>{translate("ota:batteryRequiredLiveUpdate")}</BodyText>
      </FlowPage>
    )
  }

  if (state.screen === "finishing") {
    return (
      <FlowPage colors={colors} icon="download" title={translate("ota:finishingUpdate")}>
        <BodyText colors={colors}>{translate("ota:checkingAdditionalUpdates")}</BodyText>
        <ActivityIndicator size="large" color={colors.foreground} />
      </FlowPage>
    )
  }

  if (state.screen === "update_available" || state.screen === "wifi_required") {
    const titleKey =
      state.screen === "wifi_required"
        ? "ota:wifiRequiredTitle"
        : state.versionChange
          ? "ota:downgradeAvailable"
          : "ota:updateAvailable"
    return (
      <FlowPage
        colors={colors}
        icon="download"
        title={translate(titleKey, {deviceName})}
        actions={
          <>
            <FlowButton
              colors={colors}
              disabled={state.screen === "wifi_required" ? !state.wifiStatusKnown : !state.canInstall}
              label={translate(state.screen === "wifi_required" ? "ota:setupWifi" : "ota:updateNow")}
              onPress={state.screen === "wifi_required" ? controller.openWifiSetup : controller.install}
            />
            {state.canDismiss ? (
              <FlowButton colors={colors} label={translate("ota:updateLater")} onPress={controller.finish} secondary />
            ) : null}
            {allowDevSkip && state.updateRequired ? (
              <FlowButton colors={colors} label="Skip (dev only)" onPress={controller.finish} secondary />
            ) : null}
          </>
        }>
        {state.releaseTransition ? (
          // The target release only: the glasses don't know which release they run (Mentra Live 2
          // reports per-part builds, Mentra Live its client's family version), so there is no "from".
          <BodyText colors={colors}>
            {translate("ota:offeredVersion", {version: state.releaseTransition.toVersion})}
          </BodyText>
        ) : null}
        {state.screen === "wifi_required" ? (
          <BodyText colors={colors}>{translate("ota:updateConnectWifi", {deviceName})}</BodyText>
        ) : state.versionChange ? (
          <BodyText colors={colors}>{translate("ota:downgradeDescription")}</BodyText>
        ) : null}
        {state.chainsUpdates ? <BodyText colors={colors}>{translate("ota:updateSequenceMessage")}</BodyText> : null}
      </FlowPage>
    )
  }

  if (state.screen === "dev_build") {
    return (
      <FlowPage
        actions={<FlowButton colors={colors} label={translate("common:continue")} onPress={controller.finish} />}
        colors={colors}
        icon="settings"
        title={translate("ota:devBuild")}>
        <BodyText colors={colors}>{translate("ota:devBuildNoOta")}</BodyText>
      </FlowPage>
    )
  }

  if (state.screen === "unsupported_model") {
    return (
      <FlowPage
        actions={<FlowButton colors={colors} label={translate("common:continue")} onPress={controller.finish} />}
        colors={colors}
        icon="settings"
        title={translate("ota:unsupportedModel")}>
        <BodyText colors={colors}>{translate("ota:unsupportedModelNoOta")}</BodyText>
      </FlowPage>
    )
  }

  if (state.screen === "unofficial_client") {
    return (
      <FlowPage
        actions={<FlowButton colors={colors} label={translate("common:continue")} onPress={controller.finish} />}
        colors={colors}
        icon="settings"
        title={translate("ota:unofficialClient")}>
        <BodyText colors={colors}>
          {state.glassesPackageName
            ? translate("ota:unofficialClientNoOtaNamed", {packageName: state.glassesPackageName})
            : translate("ota:unofficialClientNoOta")}
        </BodyText>
      </FlowPage>
    )
  }

  if (state.screen === "up_to_date") {
    return (
      <FlowPage
        actions={
          <FlowButton
            colors={colors}
            label={translate(state.completedUpdate ? "common:done" : "common:continue")}
            onPress={controller.finish}
          />
        }
        colors={colors}
        contentAlignment={state.changelogs.length > 0 ? "top" : "center"}
        icon="check"
        title={translate(state.completedUpdate ? "ota:updateComplete" : "ota:upToDate")}>
        <BodyText colors={colors}>{translate("ota:noUpdatesAvailable")}</BodyText>
        {state.releaseTransition ? (
          <BodyText colors={colors}>
            {translate("ota:updatedToVersion", {version: state.releaseTransition.toVersion})}
          </BodyText>
        ) : null}
        <ChangelogList changelogs={state.changelogs} colors={colors} title={translate("ota:whatsNew")} />
      </FlowPage>
    )
  }

  if (state.screen === "update_info_unavailable") {
    return (
      <FlowPage
        actions={<FlowButton colors={colors} label={translate("common:continue")} onPress={controller.finish} />}
        colors={colors}
        icon="alert"
        title={translate("ota:updateInfoUnavailable")}>
        <BodyText colors={colors}>{translate("ota:updateInfoUnavailableMessage")}</BodyText>
      </FlowPage>
    )
  }

  if (state.screen === "check_failed") {
    return (
      <FlowPage
        actions={
          <>
            <FlowButton colors={colors} label="Retry" onPress={controller.retryCheck} />
            {allowDevSkip ? (
              <FlowButton colors={colors} label="Skip (dev only)" onPress={controller.finish} secondary />
            ) : null}
          </>
        }
        colors={colors}
        icon="alert"
        title={translate("ota:checkFailed")}>
        <BodyText colors={colors}>{failureMessage(state.error, translate)}</BodyText>
      </FlowPage>
    )
  }

  if (state.versionChangePhase === "restarting" || state.versionChangePhase === "verifying") {
    return (
      <FlowPage
        colors={colors}
        icon="download"
        title={translate(
          state.versionChangePhase === "verifying" ? "ota:versionChangeVerifying" : "ota:versionChangeRestarting",
        )}>
        <ActivityIndicator size="large" color={colors.foreground} />
        <BodyText colors={colors}>{translate("ota:versionChangeKeepNearby")}</BodyText>
        <BodyText colors={colors}>{translate("ota:downgradeDuration")}</BodyText>
      </FlowPage>
    )
  }

  if (state.screen === "starting" || state.screen === "preparing_hotspot") {
    const title = translate(
      state.hotspotPhase === "downloading"
        ? "ota:downloadingToPhone"
        : state.hotspotPhase === "starting_hotspot"
          ? "ota:startingGlassesHotspot"
          : state.hotspotPhase === "joining_hotspot"
            ? "ota:connectingPhoneToGlasses"
            : "ota:startingHotspotUpdate",
    )
    const artifact = state.hotspotPhase === "downloading" ? state.hotspotArtifact : null
    return (
      <FlowPage colors={colors} icon="download" title={title}>
        {artifact ? (
          <BodyText colors={colors}>
            {translate("ota:updateFile", {
              current: String(artifact.index + 1),
              total: String(artifact.totalCount),
              component: translate(componentCopyKey[artifact.kind]),
            })}
          </BodyText>
        ) : null}
        {state.hotspotPhase === "downloading" && state.hotspotArtifactPercent !== null ? (
          <PercentText colors={colors} percent={state.hotspotArtifactPercent} />
        ) : null}
        <ActivityIndicator size="large" color={colors.foreground} />
        {/* iOS cannot read the Wi-Fi radio, and a join with Wi-Fi off can wait without failing. */}
        {state.hotspotPhase === "joining_hotspot" && Platform.OS === "ios" ? (
          <BodyText colors={colors}>{translate("ota:connectingPhoneWifiHint")}</BodyText>
        ) : null}
        <BodyText colors={colors}>Do not disconnect your glasses.</BodyText>
      </FlowPage>
    )
  }

  if (state.screen === "updating") {
    const hotspot = state.transport === "hotspot"
    const title = hotspot
      ? translate(state.phase === "download" ? "ota:transferringToGlasses" : "ota:installingOnGlasses")
      : state.phase === "download"
        ? "Downloading…"
        : "Installing…"
    return (
      <FlowPage colors={colors} icon="download" title={title}>
        {state.installingApkOnly ? <ActivityIndicator size="large" color={colors.foreground} /> : null}
        <PartList colors={colors} parts={state.parts} translate={translate} />
        <BodyText colors={colors}>Do not disconnect your glasses.</BodyText>
        {state.versionChange && state.phase === "install" ? (
          <BodyText colors={colors}>{translate("ota:downgradeDuration")}</BodyText>
        ) : null}
      </FlowPage>
    )
  }

  if (state.screen === "restarting") {
    return (
      <FlowPage colors={colors} icon="download" title={translate("ota:restartingGlasses", {deviceName})}>
        <ActivityIndicator size="large" color={colors.foreground} />
        <PartList colors={colors} parts={state.parts} translate={translate} />
        <BodyText colors={colors}>{translate("ota:restartingGlassesMessage")}</BodyText>
        <BodyText colors={colors}>{translate("ota:restartingGlassesAutomatic")}</BodyText>
      </FlowPage>
    )
  }

  if (state.screen === "complete") {
    const title = state.versionChangeConverged
      ? translate("ota:versionChangeComplete")
      : state.versionChange
        ? translate("ota:versionChangeFirmwarePassComplete")
        : "Update complete!"
    const message = state.versionChangeConverged
      ? translate("ota:versionChangeCompleteMessage")
      : state.versionChange
        ? translate("ota:versionChangeFirmwarePassCompleteMessage")
        : "Your glasses are up to date."
    return (
      <FlowPage
        actions={
          <FlowButton
            colors={colors}
            label={state.versionChange && !state.versionChangeConverged ? "Continue" : "Done"}
            onPress={controller.finish}
          />
        }
        colors={colors}
        contentAlignment={state.changelogs.length > 0 ? "top" : "center"}
        icon="check"
        title={title}>
        <BodyText colors={colors}>{message}</BodyText>
        {state.releaseTransition ? (
          <BodyText colors={colors}>
            {translate("ota:updatedToVersion", {version: state.releaseTransition.toVersion})}
          </BodyText>
        ) : null}
        <ChangelogList changelogs={state.changelogs} colors={colors} title={translate("ota:whatsNew")} />
      </FlowPage>
    )
  }

  if (state.screen === "failed") {
    return (
      <FlowPage
        actions={
          <>
            <FlowButton
              colors={colors}
              label={state.canRetry ? "Retry" : "Done"}
              onPress={state.canRetry ? controller.retryInstall : controller.finish}
            />
            {state.canOpenWifiSetup ? (
              <FlowButton colors={colors} label="Change Wi-Fi" onPress={controller.openWifiSetup} secondary />
            ) : null}
            {/* Later leaves for Home, as the offer's Later does: for an optional update, or any in a developer build. */}
            {state.canDismiss ? (
              <FlowButton colors={colors} label={translate("ota:updateLater")} onPress={controller.dismiss} secondary />
            ) : null}
          </>
        }
        colors={colors}
        icon="alert"
        title={translate("ota:updateFailed")}>
        <BodyText colors={colors}>{failureMessage(state.error, translate)}</BodyText>
        <PartList colors={colors} parts={state.parts} translate={translate} />
      </FlowPage>
    )
  }

  return (
    <FlowPage
      actions={
        superMode ? (
          <FlowButton colors={colors} label="Skip (super)" onPress={controller.discard} secondary />
        ) : undefined
      }
      colors={colors}
      icon="bluetooth"
      title="Glasses disconnected">
      <BodyText colors={colors}>Reconnecting…</BodyText>
      <ActivityIndicator size="large" color={colors.foreground} />
      <PartList colors={colors} parts={state.parts} translate={translate} />
    </FlowPage>
  )
}

type FlowPageProps = {
  actions?: React.ReactNode
  children?: React.ReactNode
  colors: MentraLiveOtaFlowTheme
  contentAlignment?: "center" | "top"
  icon: "alert" | "bluetooth" | "check" | "download" | "settings"
  title: string
}

function FlowPage({actions, children, colors, contentAlignment = "center", icon, title}: FlowPageProps) {
  return (
    <View style={styles.page} testID="mentra-live-ota-flow">
      <ScrollView
        contentContainerStyle={[styles.centerContent, contentAlignment === "top" && styles.topContent]}
        nestedScrollEnabled
        style={styles.contentScroll}
        testID="ota-page-scroll">
        <FlowIcon colors={colors} name={icon} />
        <Text style={[styles.title, {color: colors.foreground}]}>{title}</Text>
        {children}
      </ScrollView>
      {actions ? <View style={styles.actions}>{actions}</View> : <View style={styles.actionSpacer} />}
    </View>
  )
}

function BodyText({children, colors}: {children: React.ReactNode; colors: MentraLiveOtaFlowTheme}) {
  return <Text style={[styles.body, {color: colors.textDim}]}>{children}</Text>
}

function PercentText({colors, percent}: {colors: MentraLiveOtaFlowTheme; percent: number}) {
  return <Text style={[styles.percent, {color: colors.primary}]}>{Math.round(percent)}%</Text>
}

function ProgressBar({colors, percent, testID}: {colors: MentraLiveOtaFlowTheme; percent: number; testID?: string}) {
  return (
    <View style={[styles.progressTrack, {backgroundColor: colors.border}]} testID={testID}>
      <View style={[styles.progressFill, {backgroundColor: colors.primary, width: `${percent}%`}]} />
    </View>
  )
}

function partStatus(part: OtaInstallPart, translate: MentraLiveOtaFlowTranslate): string {
  if (part.state === "waiting") return translate("ota:partWaiting")
  if (part.state === "done") return `✓ ${translate("ota:partDone")}`
  if (part.state === "failed") return translate("ota:partFailed")
  if (part.phoneDownload) {
    const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(0)
    return translate("ota:partDownloadingToPhone", {
      done: megabytes(part.phoneDownload.bytesWritten),
      total: megabytes(part.phoneDownload.contentLength),
    })
  }
  if (part.percent !== null) return `${part.percent}%`
  return translate(part.phase === "prepare" ? "ota:partPreparing" : "ota:partInstalling")
}

/** One row per part of the update, each with its own state; Mentra Live 2's move together. */
function PartList({
  colors,
  parts,
  translate,
}: {
  colors: MentraLiveOtaFlowTheme
  parts: OtaInstallPart[] | undefined
  translate: MentraLiveOtaFlowTranslate
}) {
  if (!parts?.length) return null
  return (
    <View style={[styles.parts, {borderColor: colors.border}]} testID="ota-parts">
      {parts.map((part) => (
        <View key={part.kind} style={styles.part} testID={`ota-part-${part.kind}`}>
          <View style={styles.partHeader}>
            <Text style={[styles.partName, {color: colors.foreground}]}>{translate(componentCopyKey[part.kind])}</Text>
            <Text
              style={[
                styles.partStatus,
                {
                  color:
                    part.state === "failed"
                      ? colors.error
                      : part.state === "done" || part.state === "active"
                        ? colors.primary
                        : colors.textDim,
                },
              ]}>
              {partStatus(part, translate)}
            </Text>
          </View>
          {part.state === "active" ? <ProgressBar colors={colors} percent={part.percent ?? 0} /> : null}
        </View>
      ))}
    </View>
  )
}

function ChangelogMarkdown({colors, markdown}: {colors: MentraLiveOtaFlowTheme; markdown: string}) {
  const markdownStyles = useMemo<MarkedStyles>(
    () => ({
      blockquote: {
        borderLeftColor: colors.primary,
        borderLeftWidth: 3,
        marginVertical: 2,
        opacity: 1,
        paddingLeft: 12,
      },
      code: {
        backgroundColor: colors.background,
        borderColor: colors.border,
        borderRadius: 8,
        borderWidth: 1,
        padding: 12,
      },
      codespan: {
        backgroundColor: colors.border,
        color: colors.foreground,
        fontFamily: "monospace",
        fontSize: 13,
        fontStyle: "normal",
        fontWeight: "400",
      },
      em: {color: colors.textDim, fontSize: 14, lineHeight: 20},
      h1: {
        borderBottomWidth: 0,
        color: colors.foreground,
        fontSize: 18,
        fontWeight: "700",
        lineHeight: 24,
        marginVertical: 0,
        paddingBottom: 0,
      },
      h2: {
        borderBottomWidth: 0,
        color: colors.foreground,
        fontSize: 17,
        fontWeight: "700",
        lineHeight: 23,
        marginVertical: 0,
        paddingBottom: 0,
      },
      h3: {color: colors.foreground, fontSize: 16, fontWeight: "700", lineHeight: 22, marginVertical: 0},
      h4: {color: colors.foreground, fontSize: 15, fontWeight: "700", lineHeight: 21, marginVertical: 0},
      h5: {color: colors.foreground, fontSize: 14, fontWeight: "700", lineHeight: 20, marginVertical: 0},
      h6: {color: colors.textDim, fontSize: 14, fontWeight: "600", lineHeight: 20, marginVertical: 0},
      hr: {borderBottomColor: colors.border, marginVertical: 2},
      image: {borderRadius: 8},
      li: {color: colors.textDim, fontSize: 14, lineHeight: 20},
      link: {
        color: colors.primary,
        fontSize: 14,
        fontStyle: "normal",
        lineHeight: 20,
        textDecorationLine: "underline",
      },
      paragraph: {paddingVertical: 0},
      strikethrough: {color: colors.textDim, fontSize: 14, lineHeight: 20},
      strong: {color: colors.foreground, fontSize: 14, fontWeight: "700", lineHeight: 20},
      table: {borderColor: colors.border, borderRadius: 8},
      tableCell: {padding: 8},
      text: {color: colors.textDim, fontSize: 14, lineHeight: 20},
    }),
    [colors],
  )
  const markdownTheme = useMemo<NonNullable<useMarkdownHookOptions["theme"]>>(
    () => ({
      colors: {
        background: colors.background,
        border: colors.border,
        code: colors.border,
        link: colors.primary,
        text: colors.textDim,
      },
    }),
    [colors],
  )
  const elements = useMarkdown(markdown, {colorScheme: "light", styles: markdownStyles, theme: markdownTheme})

  return (
    <View style={styles.changelogMarkdownContent} testID="ota-changelog-markdown">
      {elements}
    </View>
  )
}

export function ChangelogList({
  changelogs,
  colors,
  title,
}: {
  changelogs: MentraLiveOtaController["state"]["changelogs"]
  colors: MentraLiveOtaFlowTheme
  title: string
}) {
  if (changelogs.length === 0) return null

  return (
    <View style={[styles.changelogCard, {borderColor: colors.border}]} testID="ota-changelog-card">
      <Text style={[styles.changelogTitle, {color: colors.foreground}]}>{title}</Text>
      <ScrollView
        contentContainerStyle={styles.changelogContent}
        nestedScrollEnabled
        persistentScrollbar
        showsVerticalScrollIndicator
        style={styles.changelogList}
        testID="ota-changelog-scroll">
        {changelogs.map((entry, index) => (
          <View
            key={entry.version}
            style={[
              styles.changelogEntry,
              index > 0 && styles.changelogEntryDivider,
              index > 0 && {borderTopColor: colors.border},
            ]}>
            <Text selectable style={[styles.changelogVersion, {color: colors.foreground}]}>
              {entry.version}
            </Text>
            <ChangelogMarkdown colors={colors} markdown={entry.markdown} />
          </View>
        ))}
      </ScrollView>
    </View>
  )
}

function FlowButton({
  colors,
  disabled = false,
  label,
  onPress,
  secondary = false,
}: {
  colors: MentraLiveOtaFlowTheme
  disabled?: boolean
  label: string
  onPress: () => void
  secondary?: boolean
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      // Android otherwise fades the border and the fill separately, so the border reads darker.
      needsOffscreenAlphaCompositing={disabled}
      onPress={onPress}
      style={({pressed}) => [
        styles.button,
        {
          backgroundColor: secondary ? colors.background : colors.foreground,
          borderColor: secondary ? colors.border : disabled ? "transparent" : colors.foreground,
          opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
        },
      ]}
      testID={`button-${label}`}>
      <Text style={[styles.buttonText, {color: secondary ? colors.foreground : colors.background}]}>{label}</Text>
    </Pressable>
  )
}

function MentraMark({color}: {color: string}) {
  return (
    <Svg width={33} height={18} viewBox="0 0 50 27" fill="none">
      <Rect y={14.8072} width={11.8457} height={11.8457} fill={color} />
      <Path d="M9.36639 0L30.7163 14.8072V26.6529L9.36639 11.8457V0Z" fill={color} />
      <Path d="M28.6501 0L50 14.8072V26.6529L28.6501 11.8457V0Z" fill={color} />
    </Svg>
  )
}

function FlowIcon({colors, name}: {colors: MentraLiveOtaFlowTheme; name: FlowPageProps["icon"]}) {
  const color = name === "alert" || name === "bluetooth" ? colors.error : colors.primary
  if (name === "download" || name === "check") {
    // Lucide arrow-down-to-line and check; see ./lucide-LICENSE.txt.
    return (
      <View style={styles.svgIcon}>
        <Svg
          width={64}
          height={64}
          viewBox="0 0 24 24"
          fill="none"
          stroke={color}
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round">
          {name === "download" ? (
            <>
              <Path d="M12 17V3" />
              <Path d="m6 11 6 6 6-6" />
              <Path d="M19 21H5" />
            </>
          ) : (
            <Path d="M20 6 9 17l-5-5" />
          )}
        </Svg>
      </View>
    )
  }
  const glyph = name === "alert" ? "!" : name === "settings" ? "⚙" : "⌁"
  return <Text style={[styles.icon, {color}]}>{glyph}</Text>
}

const styles = StyleSheet.create({
  safeArea: {flex: 1},
  header: {
    alignItems: "center",
    flexDirection: "row",
    height: 48,
    justifyContent: "space-between",
    paddingHorizontal: 20,
  },
  page: {flex: 1, paddingBottom: 24, paddingHorizontal: 24},
  contentScroll: {flex: 1},
  centerContent: {alignItems: "center", flexGrow: 1, gap: 16, justifyContent: "center"},
  topContent: {justifyContent: "flex-start", paddingBottom: 16, paddingTop: 12},
  actionSpacer: {height: 48},
  actions: {gap: 12},
  icon: {fontSize: 64, fontWeight: "500", lineHeight: 72, textAlign: "center"},
  svgIcon: {alignItems: "center", height: 72, justifyContent: "center", width: 72},
  title: {fontSize: 20, fontWeight: "600", textAlign: "center"},
  body: {fontSize: 14, lineHeight: 20, maxWidth: 420, textAlign: "center"},
  percent: {fontSize: 30, fontVariant: ["tabular-nums"], fontWeight: "700"},
  progressTrack: {borderRadius: 4, height: 8, maxWidth: 420, overflow: "hidden", width: "100%"},
  progressFill: {borderRadius: 4, height: 8},
  parts: {borderRadius: 16, borderWidth: 1, gap: 16, maxWidth: 420, padding: 16, width: "100%"},
  part: {gap: 8},
  partHeader: {alignItems: "center", flexDirection: "row", justifyContent: "space-between"},
  partName: {fontSize: 15, fontWeight: "600"},
  partStatus: {fontSize: 14, fontVariant: ["tabular-nums"], fontWeight: "600"},
  changelogCard: {
    borderRadius: 16,
    borderWidth: 1,
    flexGrow: 1,
    gap: 12,
    maxWidth: 420,
    minHeight: 200,
    padding: 16,
    width: "100%",
  },
  changelogTitle: {fontSize: 16, fontWeight: "700"},
  // Bound the notes themselves so the card can grow for its title, but not for all of the Markdown.
  changelogList: {flexGrow: 1, height: 120, width: "100%"},
  changelogContent: {gap: 20, paddingBottom: 4},
  changelogEntry: {gap: 8},
  changelogEntryDivider: {borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 20},
  changelogVersion: {fontSize: 14, fontWeight: "600"},
  changelogMarkdownContent: {gap: 10},
  button: {
    alignItems: "center",
    borderRadius: 50,
    borderWidth: 1,
    justifyContent: "center",
    minHeight: 44,
    paddingHorizontal: 20,
  },
  buttonText: {fontSize: 14, fontWeight: "500"},
})
