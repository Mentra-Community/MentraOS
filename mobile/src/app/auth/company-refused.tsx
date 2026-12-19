import {useLocalSearchParams} from "expo-router"
import {ScrollView, TouchableOpacity, View} from "react-native"

import {Button, Header, Screen, Text} from "@/components/ignite"
import {translate} from "@/i18n"
import {useNavigationStore} from "@/stores/navigation"

/**
 * A company sign-in Microsoft or Core turned down for this person: their organization hasn't given them Mentra, or
 * Core won't take the account. Nothing of the sign-in is left on the phone; they go back and try another account.
 */
export default function CompanyRefusedScreen() {
  const {email = "", refusal} = useLocalSearchParams<{email?: string; refusal?: string}>()
  const {goBack, replaceAll} = useNavigationStore.getState()
  const notAllowed = refusal === "not_allowed"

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
          <Text preset="heading" className="text-2xl font-bold text-foreground text-center pt-6 pb-6">
            {translate(notAllowed ? "workspace:notAllowedTitle" : "workspace:refusedTitle")}
          </Text>
          <Text className="text-base text-muted-foreground mb-8">
            {translate(notAllowed ? "workspace:notAllowedDescription" : "workspace:refusedDescription", {email})}
          </Text>
          <Button preset="primary" text={translate("workspace:tryAnotherAccount")} onPress={goBack} />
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
