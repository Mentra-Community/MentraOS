import {ScrollView, View} from "react-native"

import {DeviceTypes, SETTINGS, isMentraLive, useSetting} from "@mentra/engine"
import {MicrophoneGateSettings} from "@/components/glasses/settings/MicrophoneGateSettings"
import {MicrophoneSelector} from "@/components/glasses/settings/MicrophoneSelector"
import {VoiceIsolationSetting} from "@/components/glasses/settings/VoiceIsolationSetting"
import {Header, Screen, Text} from "@/components/ignite"
import {RouteButton} from "@/components/ui/RouteButton"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n"
import {useNavigationStore} from "@/stores/navigation"

export default function MicrophoneScreen() {
  const {theme} = useAppTheme()
  const {goBack, push} = useNavigationStore.getState()
  const [defaultWearable] = useSetting(SETTINGS.default_wearable.key)
  const [superMode] = useSetting<boolean>(SETTINGS.super_mode.key)
  const liveGlasses = isMentraLive(defaultWearable)
  const isLive2 = defaultWearable === DeviceTypes.LIVE_2

  return (
    <Screen preset="fixed">
      <Header titleTx="microphoneSettings:title" leftIcon="chevron-left" onLeftPress={goBack} />
      <ScrollView style={{marginHorizontal: -theme.spacing.s4, paddingHorizontal: theme.spacing.s4}}>
        <View className="gap-6 pt-6">
          <MicrophoneSelector />
          {isLive2 && <VoiceIsolationSetting />}
          {liveGlasses && <MicrophoneGateSettings />}
          {superMode && liveGlasses && (
            <RouteButton
              label={translate("microphoneSettings:tuningTitle")}
              subtitle={translate("microphoneSettings:tuningEntrySubtitle")}
              onPress={() => push("/miniapps/settings/mic-tuning")}
            />
          )}
          <View className="px-1">
            <Text
              style={{color: theme.colors.textDim, fontSize: 13, lineHeight: 18}}
              text={translate("microphoneSettings:infoDescription")}
            />
          </View>
        </View>
      </ScrollView>
    </Screen>
  )
}
