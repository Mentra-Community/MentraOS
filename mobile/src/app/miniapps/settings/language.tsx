import {useFocusEffect} from "@react-navigation/native"
import {useCallback, useState} from "react"
import {Keyboard, Pressable, ScrollView, TextInput, View} from "react-native"

import {Header, Icon, Screen, Text} from "@/components/ignite"
import {OptionList} from "@/components/ui/Options"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n"
import {useNavigationStore} from "@/stores/navigation"
import {languageCode, languageName, languagesByName, searchFinds, searchFindsLanguage} from "@/utils/languageNames"
import {SETTINGS, useSetting} from "@mentra/engine"
import {phoneLanguage, registryLanguage} from "@mentra/engine-host-internal"

const PHONE = "phone"

/**
 * The person's language: the phone's, or one they choose. Choosing one goes back to Speech. A search pinned at the top
 * finds a language by its own name or its English name; the phone's language stays first when it is found.
 */
export default function LanguageSettingsScreen() {
  const {theme} = useAppTheme()
  const {goBack} = useNavigationStore.getState()
  const [preferred, setPreferred] = useSetting<string>(SETTINGS.preferred_language.key)
  const [query, setQuery] = useState("")
  // Android keeps the keyboard up after the search's page is gone, over Speech and Settings: close it on leaving.
  useFocusEffect(useCallback(() => () => Keyboard.dismiss(), []))

  const phone = phoneLanguage()
  const phoneLabel = translate("settings:phoneLanguage", {name: languageName(phone)})
  const options = [
    ...(searchFinds(query, [phoneLabel]) || searchFindsLanguage(query, phone) ? [{key: PHONE, label: phoneLabel}] : []),
    ...languagesByName()
      .filter((code) => searchFindsLanguage(query, code))
      .map((code) => ({key: code, label: languageName(code)})),
  ]

  return (
    <Screen preset="fixed">
      <Header
        title={translate("settings:language")}
        leftIcon="chevron-left"
        onLeftPress={() => goBack()}
        titleMode="flex"
        titleStyle={{textAlign: "left", paddingLeft: theme.spacing.s3}}
      />
      <View className="flex-row items-center rounded-2xl px-4 h-12 mt-4 bg-primary-foreground">
        <Icon name="search" size={20} color={theme.colors.muted_foreground} />
        <TextInput
          accessibilityLabel={translate("settings:languageSearch")}
          testID="settings.language.search"
          placeholder={translate("settings:languageSearch")}
          placeholderTextColor={theme.colors.muted_foreground}
          value={query}
          onChangeText={setQuery}
          autoCorrect={false}
          autoCapitalize="none"
          className="flex-1 ml-2 text-foreground text-lg"
          style={{color: theme.colors.foreground, lineHeight: 21.5}}
          hitSlop={16}
        />
        {query.length > 0 && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={translate("home:clearSearch")}
            testID="settings.language.clearSearch"
            onPress={() => setQuery("")}
            style={({pressed}) => ({opacity: pressed ? 0.2 : 1})}>
            <Icon name="x" size={20} color={theme.colors.muted_foreground} />
          </Pressable>
        )}
      </View>
      <ScrollView className="pt-6 px-6 -mx-6" keyboardShouldPersistTaps="handled">
        <Text text={translate("settings:languageFooter")} size="xs" style={{marginBottom: theme.spacing.s4}} />
        {options.length > 0 ? (
          <OptionList
            selected={(registryLanguage(preferred) && languageCode(preferred)) || PHONE}
            onSelect={(key) => {
              void setPreferred(key === PHONE ? "" : (registryLanguage(key) ?? ""))
              goBack()
            }}
            options={options}
          />
        ) : (
          <Text
            text={translate("settings:languageNoMatch", {query: query.trim()})}
            className="text-muted-foreground text-center py-8"
          />
        )}
      </ScrollView>
    </Screen>
  )
}
