import i18n from "i18next"

import {loadDateFnsLocale} from "@/utils/formatDate"
import {onPreferredLanguageChange, preferredLanguage} from "@mentra/engine-host-internal"

import {screenLanguage} from "./i18n"

let following = false

/**
 * The screens in the person's language (Settings, Speech) from now on: at once, and again whenever it changes. A screen
 * shows a new language the next time it draws.
 */
export async function followPreferredLanguage(): Promise<void> {
  const show = (language: string) => i18n.changeLanguage(screenLanguage(language)).then(loadDateFnsLocale)
  if (!following) {
    following = true
    onPreferredLanguageChange((language) => void show(language))
  }
  await show(preferredLanguage())
}
