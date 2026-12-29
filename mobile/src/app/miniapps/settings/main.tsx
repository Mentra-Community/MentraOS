import {useFocusEffect} from "expo-router/react-navigation"
import {Platform, View} from "react-native"
import {ScrollView} from "react-native-gesture-handler"

import {VersionInfo} from "@/components/dev/VersionInfo"
import {Icon, Screen, Text} from "@/components/ignite"
import {DeviceSettingsSection} from "@/components/settings/DeviceSettingsSection"
import {Group} from "@/components/ui/Group"
import {RouteButton} from "@/components/ui/RouteButton"
import {Spacer} from "@/components/ui/Spacer"
import {useAppTheme} from "@/contexts/ThemeContext"
import {useNavigationStore} from "@/stores/navigation"
import {translate} from "@/i18n"
import {openFeedback} from "@/services/bugReport/openFeedback"
import {refreshMyWorkspace, useMyWorkspaceStore} from "@/services/fleet/myWorkspace"
import {useDeployment} from "@/services/deployment"
import {isMiniappDevelopmentAllowed} from "@/services/deployment/miniappDevelopmentPolicy"
import {SETTINGS, useSetting} from "@mentra/engine"
import {useCallback, useRef, type ComponentRef} from "react"
import {useRegisterCapsule} from "@/stores/capsule"

export default function MainSettingsPage() {
  const {theme} = useAppTheme()
  const {push} = useNavigationStore.getState()
  const [debugMode] = useSetting(SETTINGS.debug_mode.key)
  const [superMode] = useSetting(SETTINGS.super_mode.key)
  const [appearanceMenuEnabled] = useSetting(SETTINGS.appearance_menu_enabled.key)
  const {activeDeployment} = useDeployment()
  const viewShotRef = useRef<ComponentRef<typeof View>>(null)
  const workspace = useMyWorkspaceStore((state) => state.workspace)
  const removedFrom = useMyWorkspaceStore((state) => state.removedFrom)

  // The role can change in the portal at any time: read it again each time the page gains focus.
  useFocusEffect(
    useCallback(() => {
      void refreshMyWorkspace()
    }, []),
  )

  useRegisterCapsule({
    packageName: "com.mentra.settings",
    viewShotRef,
    visibleOnRoutes: ["/miniapps/settings/"],
    offsetRight: theme.spacing.s2,
  })

  return (
    // The bottom edge keeps the page above the system navigation bar or home indicator, so its end (the version) is not
    // drawn under it.
    <Screen preset="fixed" safeAreaEdges={["top", "bottom"]} ref={viewShotRef} className="px-0">
      <ScrollView
        className="px-6"
        // The top padding clears the miniapp capsule (minimize and close), which floats over the page's top right corner,
        // 8 to 40 below the safe area: the glasses' picture, at the right of the page's first line, starts just under it.
        // It is the content's padding, so the page scrolls under the capsule. Not the ScrollView's own: Android leaves
        // that out of its scroll range, so that much of the end of the page could not be scrolled into view.
        contentContainerStyle={{paddingTop: theme.spacing.s12}}
        contentInsetAdjustmentBehavior="automatic"
        // Keep the indicator at the viewport edge during the miniapp's animated transitions.
        automaticallyAdjustsScrollIndicatorInsets={false}>
        <View style={{flex: 1, gap: theme.spacing.s6}}>
          {/* The glasses come first: their name and picture head their settings. With none paired, an offer to pair some. */}
          <DeviceSettingsSection />

          {workspace ? (
            <Group title={translate("fleet:settingsGroup")}>
              <RouteButton
                icon={<Icon name="building-2" size={24} color={theme.colors.secondary_foreground} />}
                label={workspace.name}
                onPress={() => push("/miniapps/settings/workspace")}
              />
            </Group>
          ) : (
            // Removed by an Owner or Admin, or left: company sign-in won't add them back, so say why they're in none.
            removedFrom && (
              <Group title={translate("fleet:settingsGroup")}>
                <Text
                  text={translate(removedFrom.left ? "fleet:leftWorkspace" : "fleet:removedFrom", {
                    workspace: removedFrom.name,
                  })}
                  className="text-[15px] leading-[21px] text-muted-foreground"
                  testID="settings.removedFrom"
                />
              </Group>
            )
          )}

          <Group title={translate("account:appSettings")}>
            {appearanceMenuEnabled && (
              <RouteButton
                icon={<Icon name="sun" size={24} color={theme.colors.secondary_foreground} />}
                label={translate("settings:appAppearance")}
                onPress={() => push("/miniapps/settings/appearance")}
              />
            )}
            {(Platform.OS === "android" || superMode) && (
              <RouteButton
                icon={<Icon name="bell" size={24} color={theme.colors.secondary_foreground} />}
                label={translate("settings:notificationsSettings")}
                onPress={() => push("/miniapps/settings/notifications")}
              />
            )}
            {/* Microphone lives in the glasses settings at the top (it's a glasses mic selector) */}
            <RouteButton
              icon={<Icon name="volume" size={24} color={theme.colors.secondary_foreground} />}
              label={translate("settings:speechSettings")}
              onPress={() => push("/miniapps/settings/speech")}
            />
            <RouteButton
              icon={<Icon name="shield-lock" size={24} color={theme.colors.secondary_foreground} />}
              label={translate("settings:privacySettings")}
              onPress={() => push("/miniapps/settings/privacy")}
            />
          </Group>

          <Group title={translate("deviceSettings:advancedSettings")}>
            {debugMode && (
              <RouteButton
                icon={<Icon name="user-code" size={24} color={theme.colors.secondary_foreground} />}
                label={translate("settings:debugSettings")}
                onPress={() => push("/miniapps/settings/debug")}
                onLongPress={() => superMode && push("/miniapps/settings/super")}
              />
            )}
            {isMiniappDevelopmentAllowed(activeDeployment) && (
              <RouteButton
                icon={<Icon name="user-code" size={24} color={theme.colors.secondary_foreground} />}
                label={translate("settings:miniappDeveloperSettings")}
                onPress={() => push("/miniapps/settings/miniapp-dev")}
              />
            )}
          </Group>

          <Group title={translate("account:accountSettings")}>
            <RouteButton
              icon={<Icon name="circle-user" size={24} color={theme.colors.secondary_foreground} />}
              label={translate("settings:profileSettings")}
              onPress={() => push("/miniapps/settings/profile")}
            />
            <RouteButton
              icon={<Icon name="message-2-star" size={24} color={theme.colors.secondary_foreground} />}
              label={translate("settings:feedback")}
              // Feedback is a miniapp of its own: it opens over Settings, as any miniapp does.
              onPress={() => void openFeedback({triggerSource: "settings", sourceRoute: "/miniapps/settings/main"})}
            />
          </Group>
        </View>

        <VersionInfo />
        {/* The version's own block ends 16 under its text: with this, 24 between the text and the bottom safe-area edge. */}
        <Spacer height={theme.spacing.s2} />
      </ScrollView>
    </Screen>
  )
}
