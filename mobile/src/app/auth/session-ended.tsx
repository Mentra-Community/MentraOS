import {useLocalSearchParams} from "expo-router"
import {ScrollView, View} from "react-native"

import {Button, Header, Screen, Text} from "@/components/ignite"
import {translate} from "@/i18n"
import type {TxKeyPath} from "@/i18n/i18n"
import type {CompanySessionEnd} from "@/services/deployment"
import {focusEffectLockScreen} from "@/contexts/NavigationHistoryContext"
import {useNavigationStore} from "@/stores/navigation"

const COPY: Record<CompanySessionEnd, {title: TxKeyPath; description: TxKeyPath; action: TxKeyPath}> = {
  not_connected: {
    title: "workspace:sessionEndedNotConnectedTitle",
    description: "workspace:sessionEndedNotConnectedDescription",
    action: "workspace:backToSignIn",
  },
  not_allowed: {
    title: "workspace:sessionEndedNotAllowedTitle",
    description: "workspace:sessionEndedNotAllowedDescription",
    action: "workspace:backToSignIn",
  },
  sign_in_again: {
    title: "workspace:sessionEndedSignInAgainTitle",
    description: "workspace:sessionEndedSignInAgainDescription",
    action: "workspace:signInAgain",
  },
  refused: {
    title: "workspace:sessionEndedRefusedTitle",
    description: "workspace:sessionEndedRefusedDescription",
    action: "workspace:signInAgain",
  },
}

/**
 * A company sign-in that ended while the person was in the app (`CompanySessionEnded`): they are signed out, and
 * this says why, then takes them to the sign-in screen.
 */
export default function SessionEndedScreen() {
  const {email = "", reason} = useLocalSearchParams<{email?: string; reason?: string}>()
  const {replaceAll} = useNavigationStore.getState()
  const copy = COPY[(reason as CompanySessionEnd) in COPY ? (reason as CompanySessionEnd) : "refused"]

  focusEffectLockScreen()

  return (
    <Screen preset="fixed">
      <Header title={translate("workspace:title")} />
      <ScrollView contentContainerClassName="flex-grow" showsVerticalScrollIndicator={false}>
        <View className="flex-1 p-4">
          <Text preset="heading" className="text-2xl font-bold text-foreground text-center pt-6 pb-6">
            {translate(copy.title)}
          </Text>
          <Text className="text-base text-muted-foreground mb-8">{translate(copy.description, {email})}</Text>
          <Button preset="primary" text={translate(copy.action)} onPress={() => replaceAll("/auth/start")} />
        </View>
      </ScrollView>
    </Screen>
  )
}
