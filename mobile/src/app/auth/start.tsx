import {useLocalSearchParams} from "expo-router"
import {useEffect, useState} from "react"
import {Platform, Pressable, View} from "react-native"
import {focusEffectPreventBack} from "@/contexts/NavigationHistoryContext"
import {useNavigationStore} from "@/stores/navigation"

import {Button, Icon, Text, Screen} from "@/components/ignite"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n"
import {SETTINGS, useSetting} from "@mentra/engine"
import showAlert from "@/utils/AlertUtils"
import mentraAuth from "@/utils/auth/authClient"
import {mapAuthError} from "@/utils/auth/authErrors"
import AppleIcon from "assets/icons/component/AppleIcon"
import GoogleIcon from "assets/icons/component/GoogleIcon"
import {MentraLogoStandalone} from "@/components/brands/MentraLogoStandalone"
import {managedSignInStart, readManagedSignInConfiguration, useDeployment} from "@/services/deployment"

// A managed phone opens on its configured company once per launch; back from there stays on this screen.
let managedStartTaken = false

export default function LoginScreen() {
  const {push, setAnimation} = useNavigationStore.getState()
  const [isChina] = useSetting(SETTINGS.china_deployment.key)
  const {authError} = useLocalSearchParams<{authError?: string}>()
  const {theme} = useAppTheme()
  const {store} = useDeployment()

  // A company's device management can hide Mentra accounts, and send the phone straight on to its company.
  const [hidePersonalSignIn, setHidePersonalSignIn] = useState(false)

  focusEffectPreventBack()

  useEffect(() => {
    let cancelled = false
    void readManagedSignInConfiguration().then(async (configuration) => {
      if (cancelled) return
      setHidePersonalSignIn(configuration.hidePersonalSignIn === true)
      const start = managedSignInStart(configuration)
      if (start.kind === "none" || managedStartTaken) return
      managedStartTaken = true
      if (!(await selectDeployment(() => store.beginWorkspaceSelection()))) return
      push("/auth/workspace", {managed: start.address})
    })
    return () => {
      cancelled = true
    }
    // Read once when the first screen opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Handle auth errors passed via URL params (e.g., from expired reset links)
  useEffect(() => {
    if (authError) {
      const errorMessage = mapAuthError(authError)
      showAlert(translate("common:error"), errorMessage, [{text: translate("common:ok")}])
    }
  }, [authError])

  const handleWebLogin = async (url: string) => {
    console.log("Opening browser with:", url)
    setAnimation("fade")
    await new Promise((resolve) => setTimeout(resolve, 1))
    push("/auth/web-splash", {url})
    // await new Promise((resolve) => setTimeout(resolve, 1000))
    // await WebBrowser.openBrowserAsync(url)
  }

  const handleGoogleSignIn = async () => {
    if (!(await selectDeployment(() => store.returnToMentra()))) return
    const res = await mentraAuth.googleSignIn()
    if (res.is_error()) {
      return
    }
    const url = res.value
    handleWebLogin(url)
  }

  const handleAppleSignIn = async () => {
    if (!(await selectDeployment(() => store.returnToMentra()))) return
    const res = await mentraAuth.appleSignIn()
    if (res.is_error()) {
      console.error("Apple sign in failed:", res.error)
      return
    }
    const url = res.value
    handleWebLogin(url)
  }

  const handleSignup = async () => {
    if (!(await selectDeployment(() => store.returnToMentra()))) return
    setAnimation("simple_push")
    await new Promise((resolve) => setTimeout(resolve, 1))
    push("/auth/signup")
  }

  const handleEmailLogin = async () => {
    if (!(await selectDeployment(() => store.returnToMentra()))) return
    push("/auth/email-login")
  }

  const selectDeployment = async (select: () => Promise<void>): Promise<boolean> => {
    try {
      await select()
      return true
    } catch (error) {
      showAlert(translate("common:error"), error instanceof Error ? error.message : String(error), [
        {text: translate("common:ok")},
      ])
      return false
    }
  }

  return (
    <Screen preset="auto" contentContainerStyle={{flexGrow: 1, flexShrink: 0, flexBasis: "auto"}}>
      <View className="grow justify-center p-4">
        <View className="items-center justify-center mb-4">
          <MentraLogoStandalone width={100} height={48} />
        </View>

        <Text
          text="Mentra"
          className="text-[46px] text-primary-foreground text-secondary-foreground text-center mb-2 pt-8 pb-4"
        />

        <Text tx="login:subtitle" className="text-base text-secondary-foreground text-center text-xl mb-4">
          {translate("login:subtitle")}
        </Text>

        {!hidePersonalSignIn && (
          <>
            <View className="mb-4">
              <View className="gap-4">
                <Button
                  preset="primary"
                  text={translate("login:signUpWithEmail")}
                  onPress={handleSignup}
                  LeftAccessory={() => <Icon name="mail" size={20} color={theme.colors.background} />}
                />

                {!isChina && (
                  <Button
                    preset="secondary"
                    text={translate("login:continueWithGoogle")}
                    onPress={handleGoogleSignIn}
                    LeftAccessory={() => <GoogleIcon />}
                  />
                )}

                {Platform.OS === "ios" && !isChina && (
                  <Button
                    preset="secondary"
                    text={translate("login:continueWithApple")}
                    onPress={handleAppleSignIn}
                    LeftAccessory={() => <AppleIcon color={theme.colors.foreground} />}
                  />
                )}
              </View>
            </View>

            {/* Already have an account? Log in */}
            <View className="flex-row flex-wrap justify-center items-center gap-1 mt-2">
              <Text className="text-sm text-muted-foreground">{translate("login:alreadyHaveAccount")}</Text>
              <Pressable
                onPress={handleEmailLogin}
                onAccessibilityTap={handleEmailLogin}
                style={({pressed}) => ({opacity: pressed ? 0.2 : 1})}>
                <Text className="text-sm text-secondary-foreground font-semibold">{translate("login:logIn")}</Text>
              </Pressable>
            </View>

            <Text className="text-[11px] text-muted-foreground text-center mt-2">{translate("login:termsText")}</Text>

            <View className="flex-row items-center my-6">
              <View className="flex-1 h-px bg-border" />
              <Text className="mx-3 text-sm text-muted-foreground">{translate("workspace:or")}</Text>
              <View className="flex-1 h-px bg-border" />
            </View>
          </>
        )}

        <Button
          preset="secondary"
          text={translate("workspace:connectAction")}
          onPress={async () => {
            // Stop Mentra telemetry/cloud effects before contacting the
            // customer workspace, even when a prior consumer selection was
            // persisted on this installation.
            if (!(await selectDeployment(() => store.beginWorkspaceSelection()))) return
            push("/auth/workspace")
          }}
          LeftAccessory={() => <Icon name="building" size={20} color={theme.colors.foreground} />}
        />
      </View>
    </Screen>
  )
}
