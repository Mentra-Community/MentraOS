import {useState} from "react"
import {ScrollView, TextInput, View} from "react-native"

import {
  isDevelopmentApp,
  packageNameOfApp,
  SETTINGS,
  systemMiniappDevelopmentAvailable,
  useApps,
  useSetting,
} from "@mentra/engine"

import {Button, Header, Screen, Text} from "@/components/ignite"
import ToggleSetting from "@/components/settings/ToggleSetting"
import GlassView from "@/components/ui/GlassView"
import {Group} from "@/components/ui/Group"
import {RouteButton} from "@/components/ui/RouteButton"
import {Spacer} from "@/components/ui/Spacer"
import {useAppTheme} from "@/contexts/ThemeContext"
import {useNavigationStore} from "@/stores/navigation"
import {translate} from "@/i18n"
import {deploymentStore} from "@/services/deployment"
import {showLeaveAppAlert} from "@/utils/AlertUtils"

export default function MiniappDeveloperSettingsScreen() {
  const {theme} = useAppTheme()
  const {goBack, push} = useNavigationStore.getState()
  const [showOnHomeScreen, setShowOnHomeScreen] = useSetting(SETTINGS.miniapp_dev_mode.key)
  const [systemDevPackage, setSystemDevPackage] = useSetting<string>(SETTINGS.system_miniapp_dev_package.key)
  const [systemDevDraft, setSystemDevDraft] = useState(systemDevPackage ?? "")
  const [wakeHandler, setWakeHandler] = useSetting<string>(SETTINGS.wake_word_handler_package.key)
  const [wakeHandlerDraft, setWakeHandlerDraft] = useState(wakeHandler ?? "")
  const [wakeKeywords, setWakeKeywords] = useSetting<string>(SETTINGS.wake_word_keywords.key)
  const [wakeClassic, setWakeClassic] = useSetting<boolean>(SETTINGS.wake_word_classic.key)
  const [wakeKeywordsDraft, setWakeKeywordsDraft] = useState(wakeKeywords ?? "")
  const devPackages = [
    ...new Set(useApps().flatMap((app) => (isDevelopmentApp(app.packageName) ? [packageNameOfApp(app.packageName)] : []))),
  ]
  const deployment = deploymentStore.getActive()
  const documentationUrl = deployment.manifest.links.documentationUrl

  return (
    <Screen preset="fixed">
      <Header titleTx="miniappDevSettings:title" leftIcon="chevron-left" onLeftPress={() => goBack()} />

      <ScrollView className="flex px-6 -mx-6">
        <View className="flex gap-6 mt-6">
          <GlassView className="bg-primary-foreground rounded-2xl px-4 py-4 gap-3">
            <Text className="text-base font-semibold text-text" tx="miniappDevSettings:headline" />
            <Text className="text-[13px] leading-[18px] text-textDim" tx="miniappDevSettings:body" />
            {documentationUrl && (
              <Button
                tx="miniappDevSettings:readDocs"
                onPress={() => showLeaveAppAlert(documentationUrl)}
                preset="alternate"
                flexContainer={false}
              />
            )}
          </GlassView>

          <Group title={translate("miniappDevSettings:preferencesTitle")}>
            <ToggleSetting
              label={translate("miniappDevSettings:showOnHomeScreenLabel")}
              subtitle={translate("miniappDevSettings:showOnHomeScreenSubtitle")}
              value={showOnHomeScreen}
              onValueChange={setShowOnHomeScreen}
            />
          </Group>

          {systemMiniappDevelopmentAvailable() && (
            <Group title={translate("miniappDevSettings:systemDevTitle")}>
              <GlassView className="bg-primary-foreground rounded-2xl px-4 py-4 gap-2">
                <Text className="text-xs text-textDim" tx="miniappDevSettings:systemDevSubtitle" />
                <TextInput
                  className="bg-background border border-primary rounded-lg px-3 py-2 text-sm mt-1 mb-1 text-text"
                  placeholder="com.example.myapp"
                  placeholderTextColor={theme.colors.textDim}
                  value={systemDevDraft}
                  onChangeText={setSystemDevDraft}
                  onEndEditing={() => setSystemDevPackage(systemDevDraft.trim())}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                {devPackages.map((name) => (
                  <Button
                    key={name}
                    text={name}
                    onPress={() => {
                      setSystemDevDraft(name)
                      setSystemDevPackage(name)
                    }}
                    preset="alternate"
                    flexContainer={false}
                  />
                ))}
                {!!systemDevPackage && (
                  <Button
                    tx="miniappDevSettings:systemDevOff"
                    onPress={() => {
                      setSystemDevDraft("")
                      setSystemDevPackage("")
                    }}
                    preset="alternate"
                    flexContainer={false}
                  />
                )}
              </GlassView>
            </Group>
          )}

          {systemMiniappDevelopmentAvailable() && (
            <Group title={translate("miniappDevSettings:wakeWordTitle")}>
              <GlassView className="bg-primary-foreground rounded-2xl px-4 py-4 gap-2">
                <Text className="text-xs text-textDim" tx="miniappDevSettings:wakeWordHandlerSubtitle" />
                <TextInput
                  className="bg-background border border-primary rounded-lg px-3 py-2 text-sm mt-1 mb-1 text-text"
                  placeholder="com.example.myapp"
                  placeholderTextColor={theme.colors.textDim}
                  value={wakeHandlerDraft}
                  onChangeText={setWakeHandlerDraft}
                  onEndEditing={() => setWakeHandler(wakeHandlerDraft.trim())}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                {devPackages.map((name) => (
                  <Button
                    key={name}
                    text={name}
                    onPress={() => {
                      setWakeHandlerDraft(name)
                      setWakeHandler(name)
                    }}
                    preset="alternate"
                    flexContainer={false}
                  />
                ))}
                {!!wakeHandler && (
                  <Button
                    tx="miniappDevSettings:systemDevOff"
                    onPress={() => {
                      setWakeHandlerDraft("")
                      setWakeHandler("")
                    }}
                    preset="alternate"
                    flexContainer={false}
                  />
                )}
                <ToggleSetting
                  label={translate("miniappDevSettings:wakeWordClassicLabel")}
                  subtitle={translate("miniappDevSettings:wakeWordClassicSubtitle")}
                  value={wakeClassic === true}
                  onValueChange={setWakeClassic}
                />
                <Text className="text-xs text-textDim mt-2" tx="miniappDevSettings:wakeWordKeywordsSubtitle" />
                <TextInput
                  className="bg-background border border-primary rounded-lg px-3 py-2 text-xs mt-1 mb-1 text-text"
                  placeholder="HH EY1 M EH1 N T R AH0 :3.2 #0.02 @HEY_MENTRA"
                  placeholderTextColor={theme.colors.textDim}
                  value={wakeKeywordsDraft}
                  onChangeText={setWakeKeywordsDraft}
                  multiline
                  autoCapitalize="characters"
                  autoCorrect={false}
                />
                <Button
                  tx="miniappDevSettings:wakeWordKeywordsSave"
                  onPress={() => setWakeKeywords(wakeKeywordsDraft.trim())}
                  preset="alternate"
                  flexContainer={false}
                />
                {!!wakeKeywords && (
                  <Button
                    tx="miniappDevSettings:wakeWordKeywordsDefault"
                    onPress={() => {
                      setWakeKeywordsDraft("")
                      setWakeKeywords("")
                    }}
                    preset="alternate"
                    flexContainer={false}
                  />
                )}
              </GlassView>
            </Group>
          )}

          <Group title={translate("miniappDevSettings:toolsTitle")}>
            <RouteButton
              label={translate("miniappDevSettings:scanLabel")}
              subtitle={translate("miniappDevSettings:scanSubtitle")}
              onPress={() => push("/miniapps/miniappdev/scanner")}
            />
            <RouteButton
              label={translate("miniappDevSettings:loadUrlLabel")}
              subtitle={translate("miniappDevSettings:loadUrlSubtitle")}
              onPress={() => push("/miniapps/miniappdev/developer-url")}
            />
          </Group>
        </View>
        <Spacer height={theme.spacing.s12} />
      </ScrollView>
    </Screen>
  )
}
