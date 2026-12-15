import {MiniappColumn} from "@mentra/miniapp/ui"

import {CaptionSettings} from "../hooks/useSettings"
import {getFlagEmoji, getLanguageName, myLanguageChoice} from "../lib/languages"

interface LanguageBarProps {
  connected: boolean
  accentColor: string
  accentForeground: string
  settings: CaptionSettings | null
  onPress: () => void
}

/** The bar under the header that shows the caption languages and opens their picker. */
export function LanguageBar({connected, accentColor, accentForeground, settings, onPress}: LanguageBarProps) {
  // Until the settings arrive, the default language holds the row's place (hidden).
  const language = settings?.language ?? "auto"
  const languageHints = settings?.languageHints ?? []
  return (
    <button
      onClick={onPress}
      className="w-full shrink-0 bg-white dark:bg-zinc-900 rounded-bl-2xl rounded-br-2xl backdrop-blur-lg hover:bg-gray-50 dark:hover:bg-zinc-800 transition-colors shadow-md">
      <MiniappColumn className="px-3 py-3 flex items-center gap-2">
        {/* The row is drawn from the first render, before the settings arrive, with its chips hidden until
            then: it keeps one height, so the page under it doesn't jump down when they do. */}
        {/* Connection status indicator - before all chips */}
        <div
          className={`w-2.5 h-2.5 rounded-full flex-shrink-0 transition-colors ${
            connected ? "bg-green-500" : "bg-red-500"
          } ${settings ? "" : "invisible"}`}
          style={connected ? {backgroundColor: accentColor} : {}}
          title={connected ? "Connected" : "Disconnected"}
        />

        {/* Scrollable chips container with fade-out edges */}
        <div className={`relative flex-1 min-w-0 ${settings ? "" : "invisible"}`} aria-hidden={!settings}>
          {/* Left fade gradient */}
          <div className="absolute left-0 top-0 bottom-0 w-1 bg-gradient-to-r from-white dark:from-zinc-900 to-transparent pointer-events-none z-10" />

          {/* Scrollable chips */}
          <div className="flex items-center gap-3 overflow-x-auto scrollbar-hide">
            <div className="px-0"></div>
            {/* Primary language chip */}
            <div
              className="flex items-center gap-2 px-3 py-1.5 rounded-full flex-shrink-0"
              style={{backgroundColor: accentColor, color: accentForeground}}>
              <span className="text-base">
                {language === "auto" ? myLanguageChoice(settings?.myLanguage).flag : getFlagEmoji(language)}
              </span>
              <span className="text-sm font-semibold font-['Inter']">
                {language === "auto" ? myLanguageChoice(settings?.myLanguage).label : getLanguageName(language)}
              </span>
            </div>

            {/* Hint chips */}
            {languageHints.map((hint) => (
              <div
                key={hint}
                className="flex items-center gap-2 px-3 py-1.5 rounded-full flex-shrink-0"
                style={{backgroundColor: accentColor, color: accentForeground}}>
                <span className="text-base">{getFlagEmoji(hint)}</span>
                <span className="text-sm font-semibold font-['Inter']">{getLanguageName(hint)}</span>
              </div>
            ))}
            <div className="px-0"></div>
          </div>

          {/* Right fade gradient */}
          <div className="absolute right-0 top-0 bottom-0 w-1 bg-gradient-to-l from-white dark:from-zinc-900 to-transparent pointer-events-none z-10" />
        </div>

        {/* Dropdown arrow - fixed at right edge, always visible */}
        <svg
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className="flex-shrink-0">
          <path
            d="M6 9L12 15L18 9"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="text-gray-600 dark:text-zinc-300"
          />
        </svg>
      </MiniappColumn>
    </button>
  )
}
