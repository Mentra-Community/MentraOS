import {Search, X, Check} from "lucide-react"
import type {CSSProperties} from "react"
import {useState} from "react"
import {MiniappColumn} from "@mentra/miniapp/ui"

import {AVAILABLE_LANGUAGES, getFlagEmoji, getLanguageName, myLanguageChoice} from "../lib/languages"

interface LanguageSelectorProps {
  currentLanguage: string
  currentHints: string[]
  /** The person's language in the Mentra App, which "auto" follows. */
  myLanguage: string | null
  accentColor?: string
  accentForeground?: string
  onSave: (language: string, hints: string[]) => Promise<void>
  onCancel: () => void
}

export function LanguageSelector({
  currentLanguage,
  currentHints,
  myLanguage,
  accentColor = "#6DAEA6",
  accentForeground = "#FFFFFF",
  onSave,
  onCancel,
}: LanguageSelectorProps) {
  // The picker is a draft, seeded once when it opens: the background resends the saved settings whenever the
  // host re-announces its UI, and those must not undo a pick before Save.
  const [tempLanguage, setTempLanguage] = useState(currentLanguage)
  const [tempHints, setTempHints] = useState<string[]>(currentHints)
  const [searchQuery, setSearchQuery] = useState("")
  const [saving, setSaving] = useState(false)

  const handleLanguageClick = (code: string) => {
    if (tempLanguage === code) {
      // Deselecting primary
      if (tempHints.length > 0) {
        // Promote first hint to primary
        const newPrimary = tempHints[0]
        setTempLanguage(newPrimary)
        setTempHints((prev) => prev.slice(1))
      } else {
        // Deselecting the last language - back to the person's language
        setTempLanguage("auto")
      }
    } else if (tempHints.includes(code)) {
      // Deselecting hint
      setTempHints((prev) => prev.filter((c) => c !== code))
    } else if (tempLanguage === "auto") {
      // First language selection when in auto mode - set as primary
      setTempLanguage(code)
    } else {
      // Selecting new language (as hint)
      setTempHints((prev) => [...prev, code])
    }
  }

  const mine = myLanguageChoice(myLanguage)
  const followMine = () => {
    setTempLanguage("auto")
    setTempHints([])
  }

  const isSelected = (code: string) => tempLanguage === code || tempHints.includes(code)

  const handleSave = async () => {
    setSaving(true)
    try {
      await onSave(tempLanguage, tempHints)
    } catch (error) {
      console.error("Failed to save language settings:", error)
    } finally {
      setSaving(false)
    }
  }

  const filteredLanguages = AVAILABLE_LANGUAGES.filter(
    (lang) =>
      lang.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      lang.code.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (lang.nativeName && lang.nativeName.toLowerCase().includes(searchQuery.toLowerCase())),
  )

  return (
    <div className="flex flex-col h-full bg-zinc-100 dark:bg-zinc-950">
      {/* Header / Selected Chips */}
      <MiniappColumn className="px-6 py-4 flex flex-col gap-4 shrink-0">
        <div className="flex flex-wrap gap-3">
          {/* Primary Language Chip - only show if not auto */}
          {tempLanguage !== "auto" ? (
            <div
              className="px-3 py-1.5 rounded-full flex items-center gap-2 shadow-sm"
              style={{backgroundColor: accentColor, color: accentForeground}}>
              <span className="text-lg">{getFlagEmoji(tempLanguage)}</span>
              <span className="text-sm font-semibold font-['Inter']">{getLanguageName(tempLanguage)}</span>
              <button
                onClick={() => handleLanguageClick(tempLanguage)}
                className="ml-1 p-0.5 rounded-full hover:bg-white/20">
                <X className="w-3 h-3" />
              </button>
            </div>
          ) : (
            <div
              className="px-3 py-1.5 rounded-full flex items-center gap-2 shadow-sm"
              style={{backgroundColor: accentColor, color: accentForeground}}>
              <span className="text-lg">{mine.flag}</span>
              <span className="text-sm font-semibold font-['Inter']">{mine.label}</span>
            </div>
          )}

          {/* Hint Chips */}
          {tempHints.map((code) => (
            <div
              key={code}
              className="px-3 py-1.5 rounded-full flex items-center gap-2 shadow-sm"
              style={{backgroundColor: accentColor, color: accentForeground}}>
              <span className="text-lg">{getFlagEmoji(code)}</span>
              <span className="text-sm font-semibold font-['Inter']">{getLanguageName(code)}</span>
              <button onClick={() => handleLanguageClick(code)} className="ml-1 p-0.5 rounded-full hover:bg-white/20">
                <X className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>

        {/* Search Bar */}
        <div className="relative">
          <div className="absolute inset-y-0 left-3 flex items-center pointer-events-none">
            <Search className="h-5 w-5 text-gray-400 dark:text-zinc-500" />
          </div>
          <input
            type="text"
            placeholder="Search languages"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full py-3 pl-10 pr-4 bg-white dark:bg-zinc-900 rounded-xl text-base text-gray-900 dark:text-zinc-50 placeholder-gray-400 dark:placeholder-zinc-500 focus:outline-none focus:ring-2 font-['Inter'] shadow-sm"
            style={{"--tw-ring-color": `${accentColor}80`} as CSSProperties}
          />
        </div>
      </MiniappColumn>

      {/* Language List */}
      <div className="flex-1 overflow-y-auto min-h-0">
        <MiniappColumn className="px-6 pb-4">
          <button
            onClick={followMine}
            className="w-full mb-3 px-5 py-4 flex items-center justify-between bg-white dark:bg-zinc-900 rounded-2xl shadow-sm hover:bg-gray-50 dark:hover:bg-zinc-800 transition-colors">
            <div className="flex items-center gap-4">
              <span className="text-2xl overflow-hidden">{mine.flag}</span>
              <div className="flex flex-col items-start">
                <span className="text-base font-bold text-gray-900 dark:text-zinc-50 font-['Inter']">{mine.label}</span>
                {mine.detail && (
                  <span className="text-sm text-gray-500 dark:text-zinc-400 font-['Inter']">{mine.detail}</span>
                )}
              </div>
            </div>
            {tempLanguage === "auto" && <Check className="w-5 h-5" style={{color: accentColor}} />}
          </button>
          <div className="bg-white dark:bg-zinc-900 rounded-2xl shadow-sm overflow-hidden">
            {filteredLanguages.map((lang) => {
              const selected = isSelected(lang.code)
              return (
                <button
                  key={lang.code}
                  onClick={() => handleLanguageClick(lang.code)}
                  className="w-full px-5 py-4 flex items-center justify-between hover:bg-gray-50 dark:hover:bg-zinc-800 transition-colors border-b border-gray-100 dark:border-zinc-800 last:border-0">
                  <div className="flex items-center gap-4">
                    <span className="text-2xl overflow-hidden">{getFlagEmoji(lang.code)}</span>
                    <div className="flex flex-col items-start">
                      <span className="text-base font-bold text-gray-900 dark:text-zinc-50 font-['Inter']">
                        {lang.name}
                      </span>
                      {lang.nativeName && (
                        <span className="text-sm text-gray-500 dark:text-zinc-400 font-['Inter']">
                          {lang.nativeName}
                        </span>
                      )}
                    </div>
                  </div>
                  {selected && <Check className="w-5 h-5" style={{color: accentColor}} />}
                </button>
              )
            })}
          </div>
        </MiniappColumn>
      </div>

      {/* Footer Actions */}
      <div className="bg-zinc-100 dark:bg-zinc-950 shrink-0">
        <MiniappColumn width="button" className="p-6 flex gap-4">
          <button
            onClick={onCancel}
            disabled={saving}
            className="flex-1 py-3.5 bg-white dark:bg-zinc-900 text-gray-900 dark:text-zinc-50 border border-gray-200 dark:border-zinc-800 rounded-full font-bold text-lg font-['Inter'] shadow-sm hover:bg-gray-50 dark:hover:bg-zinc-800 transition-colors">
            Cancel
          </button>
          <button
            onClick={handleSave}
            disabled={saving}
            className="flex-1 py-3.5 rounded-full font-bold text-lg font-['Inter'] shadow-sm transition-colors disabled:opacity-50"
            style={{backgroundColor: accentColor, color: accentForeground}}>
            {saving ? "Saving..." : "Save"}
          </button>
        </MiniappColumn>
      </div>
    </div>
  )
}
