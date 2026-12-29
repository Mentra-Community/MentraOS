import {useLocalSearchParams} from "expo-router"
import {Linking, ScrollView, Share, TouchableOpacity, View} from "react-native"

import {WorkspaceBrand} from "@/components/auth/WorkspaceBrand"
import {Button, Header, Icon, Screen, Text} from "@/components/ignite"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n"
import {useNavigationStore} from "@/stores/navigation"
import showAlert from "@/utils/AlertUtils"

/**
 * A work email whose company is in Microsoft but hasn't connected Mentra. Nobody signs in with it until IT
 * connects the company in the Mentra Portal: the person sends IT the connect link, or, as the admin, signs in with
 * Microsoft to connect it (an older Core gives only the link).
 */
export default function CompanyNotConnectedScreen() {
  const {
    email = "",
    domain = "",
    connectUrl,
    connectStartUrl = connectUrl,
  } = useLocalSearchParams<{
    email?: string
    domain?: string
    connectUrl?: string
    connectStartUrl?: string
  }>()
  const {goBack, replaceAll} = useNavigationStore.getState()
  const {theme} = useAppTheme()

  const sendToIt = async () => {
    if (!connectUrl) return
    try {
      await Share.share({message: translate("workspace:connectShareMessage", {domain, url: connectUrl})})
    } catch (error) {
      console.warn("Company sign-in: could not share the connect link", error)
    }
  }

  const openAsAdmin = async () => {
    if (!connectStartUrl) return
    try {
      await Linking.openURL(connectStartUrl)
    } catch (error) {
      showAlert(translate("common:error"), error instanceof Error ? error.message : String(error), [
        {text: translate("common:ok")},
      ])
    }
  }

  return (
    <Screen preset="fixed">
      <Header
        title={translate("workspace:title")}
        leftIcon="chevron-left"
        leftIconAccessibilityLabel={translate("common:back")}
        onLeftPress={goBack}
      />
      <ScrollView contentContainerClassName="flex-grow" showsVerticalScrollIndicator={false}>
        <View className="flex-1 p-4">
          <View className="items-center pt-6 pb-6">
            <WorkspaceBrand displayName={domain} />
            <Text preset="heading" className="text-2xl font-bold text-foreground text-center mt-5">
              {translate("workspace:notConnectedTitle", {domain})}
            </Text>
          </View>
          <Text className="text-base text-muted-foreground mb-8">
            {translate("workspace:notConnectedDescription", {domain, email})}
          </Text>

          {connectUrl ? (
            <View className="gap-4">
              <Button
                preset="primary"
                text={translate("workspace:sendToItTeam")}
                onPress={() => void sendToIt()}
                LeftAccessory={() => <Icon name="share" size={20} color={theme.colors.background} />}
              />
              <Button
                preset="secondary"
                text={translate("workspace:itAdmin")}
                onPress={() => void openAsAdmin()}
                LeftAccessory={() => <Icon name="external-link" size={20} color={theme.colors.foreground} />}
              />
            </View>
          ) : (
            <Text className="text-base text-muted-foreground">
              {translate("workspace:notConnectedAskIt", {domain})}
            </Text>
          )}

          <TouchableOpacity className="self-center mt-6 px-4 py-2" onPress={() => replaceAll("/auth/start")}>
            <Text
              className="text-sm text-secondary-foreground font-semibold"
              text={translate("workspace:useMentraAccount")}
            />
          </TouchableOpacity>
        </View>
      </ScrollView>
    </Screen>
  )
}
