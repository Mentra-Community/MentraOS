import {useLocalSearchParams} from "expo-router"
import {useCallback, useEffect, useRef, useState} from "react"
import {ActivityIndicator, Keyboard, ScrollView, TextInput, View} from "react-native"

import {Button, Header, Screen, Text} from "@/components/ignite"
import {useAuth} from "@/contexts/AuthContext"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n"
import {resolvedEndpoints} from "@/services/cloudClient"
import {
  type CompanySignInMessage,
  companyRefusalRoute,
  decideCompanySignIn,
  DeploymentResolutionError,
  discoverCompany,
  isCompanySignInRefused,
  resolveDeploymentCandidate,
  useDeployment,
} from "@/services/deployment"
import {useNavigationStore} from "@/stores/navigation"
import showAlert from "@/utils/AlertUtils"

/**
 * The company screen: one field for a work email or a Private Cloud's organization address. An address resolves
 * its deployment manifest, as before; a work email asks Core for its company and opens that company's Microsoft
 * sign-in. `managed` (a managed phone's configured work email or organization address) fills the field and
 * continues at once; a managed work email opens on its company's sign-in screen rather than Microsoft's page.
 */
export default function WorkspaceScreen() {
  const params = useLocalSearchParams<{managed?: string}>()
  const [workspaceUrl, setWorkspaceUrl] = useState(params.managed ?? "")
  const [message, setMessage] = useState<{reason: CompanySignInMessage; domain?: string} | null>(null)
  const [resolutionError, setResolutionError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const {goBack, push, replaceAll} = useNavigationStore.getState()
  const {setCandidate, clearCandidate} = useDeployment()
  const {signInWithCompany} = useAuth()
  const {theme} = useAppTheme()
  const requestGeneration = useRef(0)

  useEffect(
    () => () => {
      requestGeneration.current += 1
    },
    [],
  )

  const resolveOrganization = async (address: string, generation: number) => {
    try {
      const candidate = await resolveDeploymentCandidate(address, {allowInsecureLocalhost: __DEV__})
      if (generation !== requestGeneration.current) return
      setCandidate(candidate)
      push("/auth/workspace-confirm")
    } catch (cause) {
      if (generation !== requestGeneration.current) return
      console.warn("Workspace resolution failed", cause)
      setResolutionError(workspaceResolutionMessage(cause))
    }
  }

  const signInWithMicrosoft = async (email: string, domain: string, generation: number) => {
    try {
      await signInWithCompany({email, domain})
      if (generation !== requestGeneration.current) return
      replaceAll("/")
    } catch (error) {
      if (generation !== requestGeneration.current) return
      // Closing Microsoft's page is not a failure: the person is back on this screen to try again.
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
    }
  }

  const resolveWorkspace = useCallback(async () => {
    const generation = requestGeneration.current + 1
    requestGeneration.current = generation
    Keyboard.dismiss()
    setMessage(null)
    setResolutionError(null)
    setLoading(true)
    try {
      const step = await decideCompanySignIn(workspaceUrl, (email) =>
        discoverCompany(email, {coreUrl: resolvedEndpoints().core}),
      )
      if (generation !== requestGeneration.current) return
      switch (step.next) {
        case "organization":
          await resolveOrganization(step.address, generation)
          return
        case "microsoft":
          if (params.managed && step.email === params.managed.trim().toLowerCase()) {
            push("/auth/company-signin", {
              email: step.email,
              domain: step.domain,
              organizationName: step.organizationName,
            })
            return
          }
          await signInWithMicrosoft(step.email, step.domain, generation)
          return
        case "not-connected":
          push("/auth/company-not-connected", {
            email: step.email,
            domain: step.domain,
            ...(step.connectUrl ? {connectUrl: step.connectUrl} : {}),
            ...(step.connectStartUrl ? {connectStartUrl: step.connectStartUrl} : {}),
          })
          return
        case "message":
          setMessage({reason: step.reason, domain: step.domain})
          return
      }
    } finally {
      if (generation === requestGeneration.current) setLoading(false)
    }
    // The screen's handlers are recreated each render; only the typed value changes what this does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceUrl, params.managed])

  // A managed phone's configuration continues as if the person had typed it, once.
  const managedUsed = useRef(false)
  useEffect(() => {
    if (!params.managed || managedUsed.current) return
    managedUsed.current = true
    void resolveWorkspace()
  }, [params.managed, resolveWorkspace])

  const error = resolutionError ?? (message ? companySignInMessage(message.reason, message.domain) : null)
  const personal = message?.reason === "personal"

  return (
    <Screen preset="fixed">
      <Header
        title={translate("workspace:title")}
        leftIcon="chevron-left"
        onLeftPress={() => {
          requestGeneration.current += 1
          clearCandidate()
          goBack()
        }}
      />
      <ScrollView
        contentContainerClassName="flex-grow"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}>
        <View className="flex-1 p-4">
          <Text preset="heading" className="text-2xl font-bold text-foreground mb-2">
            {translate("workspace:heading")}
          </Text>
          <Text className="text-base text-muted-foreground mb-8">{translate("workspace:description")}</Text>

          <View className="mb-3">
            <Text className="text-sm font-medium text-foreground mb-2" text={translate("workspace:urlLabel")} />
            <View
              className={`flex-row items-center h-12 border rounded-lg px-3 bg-background dark:bg-transparent dark:shadow-sm ${
                error ? "border-destructive" : "border-border"
              }`}>
              <TextInput
                testID="company-sign-in-address"
                autoCapitalize="none"
                autoComplete="email"
                autoCorrect={false}
                autoFocus={!params.managed}
                className="flex-1 h-full py-0 text-[16px] text-foreground"
                editable={!loading}
                hitSlop={{top: 16, bottom: 16}}
                keyboardType="email-address"
                placeholder={translate("workspace:urlPlaceholder")}
                placeholderTextColor={theme.colors.textDim}
                returnKeyType="go"
                textContentType="emailAddress"
                value={workspaceUrl}
                onChangeText={(value) => {
                  setWorkspaceUrl(value)
                  setMessage(null)
                  setResolutionError(null)
                }}
                onSubmitEditing={() => void resolveWorkspace()}
              />
            </View>
            <Text
              className={`text-xs mt-2 ${error ? "text-destructive" : "text-muted-foreground"}`}
              text={error ?? translate(loading ? "workspace:finding" : "workspace:urlHelper")}
            />
          </View>

          {personal ? (
            <Button
              className="mt-3"
              preset="secondary"
              text={translate("workspace:backToSignIn")}
              onPress={() => replaceAll("/auth/start")}
            />
          ) : (
            <Button
              className="mt-3"
              preset="primary"
              text={translate("common:continue")}
              onPress={() => void resolveWorkspace()}
              disabled={loading || !workspaceUrl.trim()}
              LeftAccessory={loading ? () => <ActivityIndicator color={theme.colors.background} /> : undefined}
            />
          )}
        </View>
      </ScrollView>
    </Screen>
  )
}

function companySignInMessage(reason: CompanySignInMessage, domain = ""): string {
  switch (reason) {
    case "invalid":
      return translate("workspace:invalidAddress")
    case "personal":
      return translate("workspace:personalEmail")
    case "not-found":
      return translate("workspace:workAccountNotFound", {domain})
    case "unsupported-cloud":
      return translate("workspace:unsupportedCloud")
    case "unavailable":
      return translate("workspace:discoveryUnavailable")
    case "not-offered":
      return translate("workspace:companySignInNotOffered")
  }
}

function workspaceResolutionMessage(cause: unknown): string {
  if (!(cause instanceof DeploymentResolutionError)) return translate("workspace:unknownResolutionError")
  if (cause.code === "invalid-workspace") return cause.message
  if (cause.code === "not-found") return translate("workspace:notFoundError")
  if (cause.code === "network") return translate("workspace:unknownResolutionError")
  return translate("workspace:configurationError")
}
