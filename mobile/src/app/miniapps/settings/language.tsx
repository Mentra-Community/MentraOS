import {ScrollView} from "react-native"

import {Header, Screen, Text} from "@/components/ignite"
import {OptionList} from "@/components/ui/Options"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n"
import {useNavigationStore} from "@/stores/navigation"
import {languageCode, languageName, languagesByName} from "@/utils/languageNames"
import {SETTINGS, useSetting} from "@mentra/engine"
import {phoneLanguage, registryLanguage} from "@mentra/engine-host-internal"

const PHONE = "phone"

/** The person's language: the phone's, or one they choose. Choosing one goes back to Speech. */
export default function LanguageSettingsScreen() {
  const {theme} = useAppTheme()
  const {goBack} = useNavigationStore.getState()
  const [preferred, setPreferred] = useSetting<string>(SETTINGS.preferred_language.key)

  return (
    <Screen preset="fixed">
      <Header
        title={translate("settings:language")}
        leftIcon="chevron-left"
        onLeftPress={() => goBack()}
        titleMode="flex"
        titleStyle={{textAlign: "left", paddingLeft: theme.spacing.s3}}
      />
      <ScrollView className="pt-6 px-6 -mx-6">
        <Text text={translate("settings:languageFooter")} size="xs" style={{marginBottom: theme.spacing.s4}} />
        <OptionList
          selected={(registryLanguage(preferred) && languageCode(preferred)) || PHONE}
          onSelect={(key) => {
            void setPreferred(key === PHONE ? "" : (registryLanguage(key) ?? ""))
            goBack()
          }}
          options={[
            {key: PHONE, label: translate("settings:phoneLanguage", {name: languageName(phoneLanguage())})},
            ...languagesByName().map((code) => ({key: code, label: languageName(code)})),
          ]}
        />
      </ScrollView>
    </Screen>
  )
}
