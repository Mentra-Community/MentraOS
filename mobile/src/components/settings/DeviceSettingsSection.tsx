import {useEffect, useState} from "react"
import {Image, Platform, View} from "react-native"

import {ConnectDeviceButton} from "@/components/glasses/ConnectDeviceButton"
import {Button, Icon, Text} from "@/components/ignite"
import {RouteButton} from "@/components/ui/RouteButton"
import {useAppTheme} from "@/contexts/ThemeContext"
import {showAlert} from "@/contexts/ModalContext"
import {useEngineSnapshot} from "@/hooks/useEngineSnapshot"
import {translate} from "@/i18n/translate"
import {settingsPackageName} from "@/constants/miniapps"
import {useNavigationStore} from "@/stores/navigation"
import {deploymentStore} from "@/services/deployment"
import {SETTINGS, useSetting, Capabilities, DeviceTypes, getModelCapabilities, engine, isMentraLive} from "@mentra/engine"
import {getGlassesImage} from "@/utils/getGlassesImage"
import {canSetGlassesWifiNetwork} from "@/utils/wifi/glassesWifiNetwork"
import {askToForgetIosPairing} from "@/utils/pairing/iosStaleBond"
import {unpairSavedGlasses} from "@/utils/pairing/unpairSavedGlasses"

import OtaProgressSection from "@/components/glasses/OtaProgressSection"
import {Ar99OtaModal} from "@/components/settings/Ar99OtaModal"
import BrightnessSetting from "@/components/settings/BrightnessSetting"
import ToggleSetting from "@/components/settings/ToggleSetting"

const formatGlassesTitle = (title: string) => title.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase())

const isAr99Identifier = (value: unknown): boolean => {
  return typeof value === "string" && value.toUpperCase().includes(DeviceTypes.AR99)
}

/**
 * Returns whether device-information rows (bluetooth name, build number, local
 * IP) are available. Lives here so the "Device info" row can be hosted by
 * whatever page embeds the device settings while keeping the glasses-store
 * wiring in one place.
 */
export function useHasDeviceInfo(): boolean {
  const glassesInfo = useEngineSnapshot(engine.glasses.info, (onChange) => engine.glasses.onInfo(onChange))
  const wifiLocalIp = glassesInfo.wifi.state === "connected" ? glassesInfo.wifi.localIp : undefined
  const bluetoothName = glassesInfo.bluetoothName
  const buildNumber = glassesInfo.buildNumber
  const model = glassesInfo.model
  const firmwareVersion = glassesInfo.firmwareVersion
  const serialNumber = glassesInfo.serialNumber
  const btMac = glassesInfo.btMac
  return Boolean(bluetoothName || buildNumber || wifiLocalIp || model || firmwareVersion || serialNumber || btMac)
}

/**
 * The top of the main Settings page: the paired glasses' name and picture as
 * a plain heading on the page, Connect glasses under it while they are not
 * connected, then the glasses settings as a flat card stack. Every row
 * is conditional on the device's capabilities; for a connected Even Realities
 * G1 the visible order is display position → dashboard → auto-brightness →
 * microphone → device info → disconnect → unpair (the design's reference
 * layout), with capability-specific rows (G2 menu, WiFi, OTA, Nex, Mentra Live
 * button, super-mode tools) slotting in where applicable.
 *
 * With no glasses paired, the same spot holds a line that says so and a Pair
 * glasses button.
 *
 * `settings.glasses.title` is on that heading or line in both states: it is what
 * the hardware routines (`testing/routines/shared/settings.ts`) take as the
 * main Settings page being in front.
 */
export function DeviceSettingsSection() {
  const {theme} = useAppTheme()
  const [defaultWearable] = useSetting(SETTINGS.default_wearable.key)
  const hasDeviceInfo = useHasDeviceInfo()
  const glassesInfo = useEngineSnapshot(engine.glasses.info, (onChange) => engine.glasses.onInfo(onChange))
  const [autoBrightness, setAutoBrightness] = useSetting(SETTINGS.auto_brightness.key)
  const [brightness, setBrightness] = useSetting(SETTINGS.brightness.key)
  const [wearDetection, setWearDetection] = useSetting<boolean>(SETTINGS.wear_detection_enabled.key)
  // Button-action settings are no longer surfaced: subscriptions route the button
  // to miniapps; otherwise the glasses handle native capture without launching an app.
  // const [defaultButtonActionEnabled, setDefaultButtonActionEnabled] = useSetting(
  //   SETTINGS.default_button_action_enabled.key,
  // )
  // const [defaultButtonActionApp, setDefaultButtonActionApp] = useSetting(SETTINGS.default_button_action_app.key)
  const [superMode] = useSetting(SETTINGS.super_mode.key)
  const [ar99OtaVisible, setAr99OtaVisible] = useState(false)
  const glassesStatus = useEngineSnapshot(engine.glasses.status, (onChange) => engine.glasses.onStatus(onChange))
  const otaSnapshot = useEngineSnapshot(engine.ota.snapshot, engine.ota.onSnapshot)
  const glassesConnected = glassesStatus.state === "connected"

  const {push} = useNavigationStore.getState()
  const features: Capabilities = getModelCapabilities(defaultWearable)

  const otaProgress = otaSnapshot.legacyProgress
  const showAr99OtaEntry =
    deploymentStore.getActive().kind === "consumer" &&
    glassesConnected &&
    (isAr99Identifier(defaultWearable) ||
      isAr99Identifier(glassesInfo.model) ||
      isAr99Identifier(glassesInfo.bluetoothName))

  useEffect(() => {
    if (!showAr99OtaEntry && ar99OtaVisible) {
      setAr99OtaVisible(false)
    }
  }, [ar99OtaVisible, showAr99OtaEntry])

  const confirmForgetGlasses = async () => {
    let result = await showAlert({
      title: translate("settings:forgetGlasses"),
      message: translate("settings:forgetGlassesConfirm"),
      buttons: [{text: translate("common:cancel"), style: "cancel"}, {text: translate("connection:unpair")}],
      options: {allowDismiss: false},
    })
    if (result !== 1) {
      return
    }
    try {
      const forget = askToForgetIosPairing(
        Platform.OS,
        defaultWearable,
        engine.settings.get<string>(SETTINGS.device_name.key) ?? "",
        "home",
        engine.settings.get<boolean>(SETTINGS.mentra_live_former_owner_keys.key) === true,
      )
      await unpairSavedGlasses()
      useNavigationStore.getState().clearHistoryAndGoHome()
      if (forget) push(forget.route, forget.params)
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as {code?: unknown}).code) : ""
      // Native used to refuse forget() during CTKD bonding; Unpair now proceeds anyway.
      if (code === "ctkd_bonding_in_progress") {
        await showAlert({
          title: translate("settings:forgetGlasses"),
          message: translate("settings:forgetGlassesWhilePairing"),
          buttons: [{text: translate("common:ok")}],
        })
        return
      }
      console.warn("Failed to forget glasses:", error)
    }
  }

  const confirmDisconnectGlasses = async () => {
    let result = await showAlert({
      title: translate("settings:disconnectGlassesTitle"),
      message: translate("settings:disconnectGlassesConfirm"),
      buttons: [{text: translate("common:cancel"), style: "cancel"}, {text: translate("connection:disconnect")}],
      options: {allowDismiss: false},
    })

    if (result === 1) {
      engine.glasses.disconnect()
    }
  }

  // No glasses paired at all — offer to pair some where their name would be: plain text on the page, then the button.
  if (!defaultWearable) {
    return (
      <View style={{gap: theme.spacing.s3}}>
        <Text testID="settings.glasses.title" tx="deviceSettings:emptyState" className="text-base text-foreground" />
        <Button
          testID="settings.glasses.pair"
          preset="primary"
          tx="home:pairGlasses"
          onPress={() => push("/pairing/select-glasses-model")}
        />
      </View>
    )
  }

  return (
    <View style={{gap: theme.spacing.s2}}>
      {/* The heading of the rows below: the glasses' name and picture, straight on the page. Nothing here is pressed,
          so it has no surface of its own. */}
      <View className="flex-row items-center gap-4">
        <Text
          testID="settings.glasses.title"
          accessibilityRole="header"
          weight="semibold"
          className="flex-1 text-xl text-foreground"
          numberOfLines={1}
          adjustsFontSizeToFit
          text={formatGlassesTitle(defaultWearable)}
        />
        {defaultWearable !== DeviceTypes.SIMULATED && (
          <Image source={getGlassesImage(defaultWearable)} className="w-20 h-10" resizeMode="contain" />
        )}
      </View>

      {/* Connect glasses (or its connecting state) while paired but not connected */}
      {!glassesConnected && <ConnectDeviceButton />}

      {/* Display position — models with physical display adjustment */}
      {defaultWearable && features?.display?.position && (
        <RouteButton
          icon={<Icon name="locate" size={24} color={theme.colors.secondary_foreground} />}
          label={translate("settings:positionSettings")}
          onPress={() => push("/miniapps/settings/position")}
        />
      )}

      {/* Dashboard — glasses with a MentraOS-managed display dashboard only.
          Devices with a native firmware dashboard (e.g. G2) manage it on-device,
          so our dashboard settings don't apply. */}
      {defaultWearable && features?.hasDisplay && !features?.hasNativeDashboard && (
        <RouteButton
          icon={<Icon name="layout-dashboard" size={24} color={theme.colors.secondary_foreground} />}
          label={translate("settings:dashboardSettings")}
          onPress={() => push("/miniapps/settings/dashboard")}
        />
      )}

      {/* Glasses Menu — G2 only, requires connection */}
      {defaultWearable === DeviceTypes.G2 && glassesConnected && (
        <RouteButton
          icon={<Icon name="menu-2" size={24} color={theme.colors.secondary_foreground} />}
          label={translate("settings:glassesMenu")}
          onPress={() => push("/miniapps/settings/glasses-menu")}
        />
      )}

      {/* Auto-Brightness */}
      {features?.display?.adjustBrightness && glassesConnected && (
        <BrightnessSetting
          icon={<Icon name="brightness-half" size={24} color={theme.colors.secondary_foreground} />}
          label={translate("deviceSettings:autoBrightness")}
          autoBrightnessValue={autoBrightness}
          brightnessValue={brightness}
          onAutoBrightnessChange={setAutoBrightness}
          onBrightnessChange={() => {}}
          onBrightnessSet={setBrightness}
        />
      )}

      {/* Layout settings — super mode (display layout tooling) */}
      {superMode && (
        <RouteButton label={translate("settings:layoutSettings")} onPress={() => push("/miniapps/settings/layout")} />
      )}

      {/* Button Settings — Mentra Live only (G2's button is a touchpad and conflicts with the native menu).
          Hidden: button subscriptions control native capture, without launching Gallery.
          Re-enable this block if we ship a real button-config UX. */}
      {/* {glassesConnected && defaultWearable === DeviceTypes.LIVE && (
        <ButtonSettings
          enabled={defaultButtonActionEnabled}
          selectedApp={defaultButtonActionApp}
          applets={applets}
          onEnabledChange={setDefaultButtonActionEnabled}
          onAppChange={setDefaultButtonActionApp}
        />
      )} */}

      {/* Camera — action-button photo/video settings. Open while disconnected too:
          a change is saved and sent to the glasses when they next connect. */}
      {features?.hasButton && features?.hasCamera && (
        <RouteButton
          icon={<Icon name="camera" size={24} color={theme.colors.secondary_foreground} />}
          label={translate("settings:cameraSettings")}
          onPress={() => push("/miniapps/settings/camera")}
        />
      )}

      {/* Microphone */}
      <RouteButton
        icon={<Icon name="microphone" size={24} color={theme.colors.secondary_foreground} />}
        label={translate("deviceSettings:microphone")}
        onPress={() => push("/miniapps/settings/microphone")}
      />

      {/* Wear detection — Mentra Live & Mentra Live 2 (cs_swit type 11). Saved when disconnected and synced on connect. */}
      {isMentraLive(defaultWearable) && (
        <ToggleSetting
          testID={`settings.glasses.wearDetection.${wearDetection ? "on" : "off"}`}
          label={translate("deviceSettings:wearDetection")}
          subtitle={translate("deviceSettings:wearDetectionSubtitle")}
          value={!!wearDetection}
          onValueChange={(enabled) => {
            void setWearDetection(enabled)
          }}
        />
      )}

      {showAr99OtaEntry && (
        <>
          <RouteButton
            icon={<Icon name="world-download" size={24} color={theme.colors.secondary_foreground} />}
            label="Firmware Update"
            onPress={() => setAr99OtaVisible(true)}
          />
          <Ar99OtaModal visible={ar99OtaVisible} onClose={() => setAr99OtaVisible(false)} />
        </>
      )}

      {/* Wi-Fi network — connected glasses whose network the person may choose (not Mentra Live 2) */}
      {glassesConnected && canSetGlassesWifiNetwork(defaultWearable) && (
        <RouteButton
          icon={<Icon name="wifi" size={24} color={theme.colors.secondary_foreground} />}
          label={translate("settings:glassesWifiSettings")}
          onPress={() => {
            // Wi-Fi Networks is the app's page, outside this miniapp: tell it to come back here, or its Back lands on Home.
            push("/wifi/scan", {backToMiniapp: settingsPackageName})
          }}
        />
      )}

      {/* OTA Progress — OTA-capable glasses in super mode */}
      {superMode && glassesConnected && features?.hasOta && otaProgress?.progress && otaProgress?.progress < 100 && (
        <OtaProgressSection otaProgress={otaProgress} />
      )}

      {/* Nex Developer Settings — Mentra Display only */}
      {defaultWearable && defaultWearable.includes(DeviceTypes.NEX) && (
        <RouteButton
          label="Nex Developer Settings"
          subtitle="Advanced developer tools and debugging features"
          onPress={() => push("/glasses/nex-developer-settings")}
        />
      )}

      {/* Device info */}
      {hasDeviceInfo && (
        <RouteButton
          icon={<Icon name="device-ipad" size={24} color={theme.colors.secondary_foreground} />}
          label={translate("deviceSettings:deviceInformation")}
          onPress={() => push("/miniapps/settings/device-info")}
        />
      )}

      {/* Disconnect glasses */}
      {glassesConnected && defaultWearable !== DeviceTypes.SIMULATED && (
        <RouteButton
          icon={<Icon name="unlink" size={24} color={theme.colors.secondary_foreground} />}
          label={translate("deviceSettings:disconnectGlasses")}
          onPress={confirmDisconnectGlasses}
        />
      )}

      {/* Unpair glasses. Phone Mode is what a phone without glasses is, so it has nothing to unpair. */}
      {defaultWearable !== DeviceTypes.SIMULATED && (
        <RouteButton
          icon={<Icon name="unplug" size={24} color={theme.colors.secondary_foreground} />}
          label={translate("deviceSettings:forgetGlasses")}
          onPress={confirmForgetGlasses}
        />
      )}

      {/* Pair controller — super mode */}
      {superMode && (
        <RouteButton
          icon={<Icon name="bluetooth" size={24} color={theme.colors.secondary_foreground} />}
          label={translate("deviceSettings:pairController")}
          onPress={() => push("/pairing/select-controller")}
        />
      )}
    </View>
  )
}
