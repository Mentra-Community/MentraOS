import {useLocalSearchParams} from "expo-router"
import {useState} from "react"
import {ActivityIndicator, TouchableOpacity, View} from "react-native"

import MicrosoftIcon from "assets/icons/component/MicrosoftIcon"

import {WorkspaceBrand} from "@/components/auth/WorkspaceBrand"
import {Button, Screen, Text} from "@/components/ignite"
import {useAuth} from "@/contexts/AuthContext"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n"
import {companyRefusalRoute, isCompanySignInRefused} from "@/services/deployment"
import {useNavigationStore} from "@/stores/navigation"
import showAlert from "@/utils/AlertUtils"

/**
 * A managed phone's company sign-in: its configured work email found a connected company, so the app opens on
 * "Sign in to <company>", and Continue opens Microsoft's sign-in with the email filled in.
 */
export default function CompanySignInScreen() {
  const {
    email = "",
    domain = "",
    organizationName = "",
  } = useLocalSearchParams<{
    email?: string
    domain?: string
    organizationName?: string
  }>()
  const {push, replace, replaceAll} = useNavigationStore.getState()
  const {signInWithCompany} = useAuth()
  const {theme} = useAppTheme()
  const [loading, setLoading] = useState(false)

  const signIn = async () => {
    setLoading(true)
    try {
      await signInWithCompany({email, domain})
      replaceAll("/")
    } catch (error) {
      if ((error as {code?: string} | null)?.code === "ENTRA_CANCELLED") return
      if (isCompanySignInRefused(error)) {
        const screen = companyRefusalRoute(error.refusal, {email, domain})
        push(screen.path, screen.params)
        return
      }
      console.warn("Company sign-in failed", error)
      showAlert(translate("workspace:signInFailedTitle"), translate("workspace:signInFailedDescription"), [
        {text: translate("common:ok")},
      ])
    } finally {
      setLoading(false)
    }
  }

  return (
    <Screen preset="fixed">
      <View className="flex-1 justify-center p-4">
        <View className="items-center mb-6">
          <WorkspaceBrand displayName={organizationName} showFallbackName />
        </View>
        <Text preset="heading" className="text-2xl font-bold text-foreground text-center mb-2">
          {translate("workspace:signInTo", {name: organizationName})}
        </Text>
        <Text className="text-xl text-secondary-foreground text-center mb-8">
          {translate("workspace:signInDescription")}
        </Text>
        <Button
          preset="secondary"
          text={translate("workspace:continueWithMicrosoft")}
          onPress={() => void signIn()}
          disabled={loading}
          LeftAccessory={
            loading ? () => <ActivityIndicator color={theme.colors.foreground} /> : () => <MicrosoftIcon />
          }
        />
        <TouchableOpacity
          className="self-center mt-6 px-4 py-2"
          disabled={loading}
          onPress={() => replace("/auth/workspace")}>
          <Text
            className="text-sm text-secondary-foreground font-semibold"
            text={translate("workspace:useAnotherEmail")}
          />
        </TouchableOpacity>
      </View>
    </Screen>
  )
}
