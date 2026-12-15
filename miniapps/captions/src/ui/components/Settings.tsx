import {useState, useEffect} from "react"
import {MiniappColumn} from "@mentra/miniapp/ui"

import manifest from "../../../miniapp.json"
import {
  CAPTION_TIMEOUT_OPTIONS_SECONDS,
  DEFAULT_CAPTION_TIMEOUT_SECONDS,
  type CaptionPosition,
  type OfflineModelStatus,
} from "../../shared/types"
import type {CaptionSettings} from "../hooks/useSettings"
import {DisplayPreview} from "../hooks/useTranscripts"
import {OfflineModelNotice} from "./OfflineModelNotice"

interface SettingsProps {
  settings: CaptionSettings | null
  canPosition: boolean
  offlineModelStatus: OfflineModelStatus | null
  displayPreview: DisplayPreview | null
  accentColor?: string
  accentForeground?: string
  onUpdateUseOfflineStt: (enabled: boolean) => Promise<boolean>
  onUpdateDisplayLines: (lines: number) => Promise<boolean>
  onUpdateDisplayWidth: (width: number) => Promise<boolean>
  onUpdateCaptionPosition: (position: CaptionPosition) => Promise<boolean>
  onUpdateWordBreaking: (enabled: boolean) => Promise<boolean>
  onUpdateCaptionTimeoutSeconds: (seconds: number) => Promise<boolean>
  developerMode: boolean
  /** A tap on the version: enough of them in a row toggle developer mode. */
  onVersionTap: () => void
}

export function Settings({
  settings,
  canPosition,
  offlineModelStatus,
  displayPreview,
  accentColor = "#6DAEA6",
  accentForeground = "#FFFFFF",
  onUpdateUseOfflineStt,
  onUpdateDisplayLines,
  onUpdateDisplayWidth,
  onUpdateCaptionPosition,
  onUpdateWordBreaking,
  onUpdateCaptionTimeoutSeconds,
  developerMode,
  onVersionTap,
}: SettingsProps) {
  const [useOfflineStt, setUseOfflineStt] = useState(settings?.useOfflineStt ?? false)
  const [displayLines, setDisplayLines] = useState(settings?.displayLines || 3)
  const [displayWidth, setDisplayWidth] = useState(settings?.displayWidth || 1)
  const [captionPosition, setCaptionPosition] = useState<CaptionPosition>(settings?.captionPosition || "top")
  const [wordBreaking, setWordBreaking] = useState(settings?.wordBreaking ?? false)
  const [captionTimeoutSeconds, setCaptionTimeoutSeconds] = useState(
    settings?.captionTimeoutSeconds ?? DEFAULT_CAPTION_TIMEOUT_SECONDS,
  )

  // Sync local state with props when settings change (e.g., from SSE update or initial load)
  useEffect(() => {
    if (settings) {
      setUseOfflineStt(settings.useOfflineStt)
      setDisplayLines(settings.displayLines)
      setDisplayWidth(settings.displayWidth)
      setCaptionPosition(settings.captionPosition)
      setWordBreaking(settings.wordBreaking)
      setCaptionTimeoutSeconds(settings.captionTimeoutSeconds)
    }
  }, [settings])

  const handleUseOfflineSttChange = async (enabled: boolean) => {
    setUseOfflineStt(enabled)
    const success = await onUpdateUseOfflineStt(enabled)
    if (!success) {
      setUseOfflineStt(settings?.useOfflineStt ?? false)
    }
  }

  const handleDisplayLinesChange = async (lines: number) => {
    setDisplayLines(lines) // Optimistic update
    const success = await onUpdateDisplayLines(lines)
    if (!success) {
      // Revert on failure
      setDisplayLines(settings?.displayLines || 3)
    }
  }

  const handleDisplayWidthChange = async (width: number) => {
    setDisplayWidth(width) // Optimistic update
    const success = await onUpdateDisplayWidth(width)
    if (!success) {
      // Revert on failure
      setDisplayWidth(settings?.displayWidth || 1)
    }
  }

  const handleCaptionPositionChange = async (position: CaptionPosition) => {
    setCaptionPosition(position)
    const success = await onUpdateCaptionPosition(position)
    if (!success) {
      setCaptionPosition(settings?.captionPosition || "top")
    }
  }

  const handleWordBreakingChange = async (enabled: boolean) => {
    setWordBreaking(enabled) // Optimistic update
    const success = await onUpdateWordBreaking(enabled)
    if (!success) {
      // Revert on failure
      setWordBreaking(settings?.wordBreaking ?? false)
    }
  }

  const handleCaptionTimeoutChange = async (seconds: number) => {
    setCaptionTimeoutSeconds(seconds)
    const success = await onUpdateCaptionTimeoutSeconds(seconds)
    if (!success) {
      setCaptionTimeoutSeconds(settings?.captionTimeoutSeconds ?? DEFAULT_CAPTION_TIMEOUT_SECONDS)
    }
  }

  if (!settings) {
    return (
      <div className="flex items-center justify-center h-full">
        <p className="text-gray-500 dark:text-zinc-400">Loading settings...</p>
      </div>
    )
  }

  return (
    <div className="h-full overflow-y-auto bg-zinc-100 dark:bg-zinc-950">
      <MiniappColumn className="px-4 py-6 space-y-6">
        {/* Preview Section */}
        <div className="space-y-3">
          <h3 className="text-base font-semibold text-gray-900 dark:text-zinc-50 font-['Inter']">Preview</h3>
          <div
            className={`p-4 bg-white dark:bg-zinc-900 rounded-2xl shadow-sm border border-gray-100 dark:border-zinc-800 h-[180px] overflow-x-auto overflow-y-hidden flex flex-col ${
              captionPosition === "bottom" && canPosition ? "justify-end" : "justify-start"
            }`}>
            {displayPreview?.text ? (
              <div className="space-y-0.5">
                {displayPreview.lines.map((line, i) => (
                  <p
                    key={i}
                    className={`text-xs font-['Inter'] leading-tight whitespace-pre ${
                      displayPreview.isFinal ? "text-gray-800 dark:text-zinc-200" : "text-gray-500 dark:text-zinc-400"
                    }`}>
                    {line || "\u00A0"} {/* Non-breaking space for empty lines */}
                  </p>
                ))}
              </div>
            ) : (
              <p className="text-gray-400 dark:text-zinc-500 text-sm font-['Inter'] leading-relaxed italic">
                Captions will appear here
              </p>
            )}
          </div>
        </div>

        {/* Speech-to-Text Settings */}
        <div className="space-y-4">
          <h2 className="text-base font-semibold text-gray-900 dark:text-zinc-50 font-['Inter']">Speech to Text</h2>

          <div className="bg-white dark:bg-zinc-900 rounded-2xl p-4 shadow-sm border border-gray-100 dark:border-zinc-800">
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="text-base font-medium text-gray-900 dark:text-zinc-50 font-['Inter']">
                  Use Offline Speech to Text Models
                </p>
                <p className="mt-1 text-sm text-gray-500 dark:text-zinc-400 font-['Inter']">
                  Uses the downloaded on-device model instead of cloud transcription.
                </p>
              </div>
              <button
                onClick={() => handleUseOfflineSttChange(!useOfflineStt)}
                className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors ${
                  useOfflineStt ? "" : "bg-gray-300 dark:bg-zinc-600"
                }`}
                style={useOfflineStt ? {backgroundColor: accentColor} : {}}
                role="switch"
                aria-label="Use Offline Speech to Text Models"
                aria-checked={useOfflineStt}>
                <span
                  className={`inline-block h-5 w-5 transform rounded-full bg-white shadow-sm transition-transform ${
                    useOfflineStt ? "translate-x-6" : "translate-x-1"
                  }`}
                />
              </button>
            </div>
            <OfflineModelNotice enabled={useOfflineStt} status={offlineModelStatus} className="mt-3" />
          </div>
        </div>

        {/* Glasses Display Settings */}
        <div className="space-y-4">
          <h2 className="text-base font-semibold text-gray-900 dark:text-zinc-50 font-['Inter']">
            Glasses Display Settings
          </h2>

          <div className="bg-white dark:bg-zinc-900 rounded-2xl p-4 shadow-sm border border-gray-100 dark:border-zinc-800 space-y-6">
            {/* Display Lines */}
            <div className="space-y-3">
              <div className="flex items-center gap-3">
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  className="text-gray-900 dark:text-zinc-50">
                  <path d="M4 8V5a1 1 0 0 1 1-1h3" />
                  <path d="M16 4h3a1 1 0 0 1 1 1v3" />
                  <path d="M20 16v3a1 1 0 0 1-1 1h-3" />
                  <path d="M8 20H5a1 1 0 0 1-1-1v-3" />
                </svg>
                <span className="text-base font-medium text-gray-900 dark:text-zinc-50 font-['Inter']">
                  Display lines
                </span>
              </div>

              <div className="grid grid-cols-4 gap-2">
                {[2, 3, 4, 5].map((lines) => (
                  <button
                    key={lines}
                    onClick={() => handleDisplayLinesChange(lines)}
                    className={`py-3 rounded-xl text-lg font-medium font-['Inter'] transition-colors ${
                      displayLines === lines
                        ? "shadow-sm"
                        : "bg-gray-50 dark:bg-zinc-800 text-gray-900 dark:text-zinc-50 hover:bg-gray-100 dark:hover:bg-zinc-700"
                    }`}
                    style={displayLines === lines ? {backgroundColor: accentColor, color: accentForeground} : {}}>
                    {lines}
                  </button>
                ))}
              </div>
            </div>

            {/* Divider */}
            <div className="h-px bg-gray-100 dark:bg-zinc-800 w-full" />

            {/* Display Width */}
            <div className="space-y-3">
              <div className="flex items-center gap-3">
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  className="text-gray-900 dark:text-zinc-50">
                  <path d="M17 8l4 4-4 4" />
                  <path d="M7 16l-4-4 4-4" />
                  <line x1="3" y1="12" x2="21" y2="12" />
                </svg>
                <span className="text-base font-medium text-gray-900 dark:text-zinc-50 font-['Inter']">
                  Display Width
                </span>
              </div>

              <div className="grid grid-cols-3 gap-2">
                {[
                  {value: 0, label: "Narrow"},
                  {value: 1, label: "Medium"},
                  {value: 2, label: "Wide"},
                ].map((option) => (
                  <button
                    key={option.value}
                    onClick={() => handleDisplayWidthChange(option.value)}
                    className={`py-3 rounded-xl text-base font-medium font-['Inter'] transition-colors ${
                      displayWidth === option.value
                        ? "shadow-sm"
                        : "bg-gray-50 dark:bg-zinc-800 text-gray-900 dark:text-zinc-50 hover:bg-gray-100 dark:hover:bg-zinc-700"
                    }`}
                    style={
                      displayWidth === option.value ? {backgroundColor: accentColor, color: accentForeground} : {}
                    }>
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Divider */}
            <div className="h-px bg-gray-100 dark:bg-zinc-800 w-full" />

            {/* Caption Position */}
            {canPosition && (
              <>
                <div className="space-y-3">
                  <div className="flex items-center gap-3">
                    <svg
                      width="24"
                      height="24"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      className="text-gray-900 dark:text-zinc-50">
                      <path d="M8 6h8" />
                      <path d="M12 3v6" />
                      <path d="M8 18h8" />
                      <path d="M12 15v6" />
                    </svg>
                    <div>
                      <span className="text-base font-medium text-gray-900 dark:text-zinc-50 font-['Inter']">
                        Caption position
                      </span>
                      <p className="text-sm text-gray-500 dark:text-zinc-400 font-['Inter']">
                        Place captions at the top or bottom of the display
                      </p>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    {(["top", "bottom"] as const).map((position) => (
                      <button
                        key={position}
                        onClick={() => handleCaptionPositionChange(position)}
                        className={`py-3 rounded-xl text-base font-medium capitalize font-['Inter'] transition-colors ${
                          captionPosition === position
                            ? "shadow-sm"
                            : "bg-gray-50 dark:bg-zinc-800 text-gray-900 dark:text-zinc-50 hover:bg-gray-100 dark:hover:bg-zinc-700"
                        }`}
                        style={
                          captionPosition === position ? {backgroundColor: accentColor, color: accentForeground} : {}
                        }>
                        {position}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="h-px bg-gray-100 dark:bg-zinc-800 w-full" />
              </>
            )}

            {/* Caption Timeout */}
            <div className="space-y-3">
              <div className="flex items-center gap-3">
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  className="text-gray-900 dark:text-zinc-50">
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 7v5l3 2" />
                </svg>
                <div>
                  <span className="text-base font-medium text-gray-900 dark:text-zinc-50 font-['Inter']">
                    Clear captions after
                  </span>
                  <p className="text-sm text-gray-500 dark:text-zinc-400 font-['Inter']">Time without new speech</p>
                </div>
              </div>

              <div className="grid grid-cols-5 gap-2">
                {CAPTION_TIMEOUT_OPTIONS_SECONDS.map((seconds) => (
                  <button
                    key={seconds}
                    onClick={() => handleCaptionTimeoutChange(seconds)}
                    className={`py-3 rounded-xl text-base font-medium font-['Inter'] transition-colors ${
                      captionTimeoutSeconds === seconds
                        ? "shadow-sm"
                        : "bg-gray-50 dark:bg-zinc-800 text-gray-900 dark:text-zinc-50 hover:bg-gray-100 dark:hover:bg-zinc-700"
                    }`}
                    style={
                      captionTimeoutSeconds === seconds ? {backgroundColor: accentColor, color: accentForeground} : {}
                    }>
                    {seconds}s
                  </button>
                ))}
              </div>
            </div>

            {/* Divider */}
            <div className="h-px bg-gray-100 dark:bg-zinc-800 w-full" />

            {/* Word Breaking */}
            <div className="space-y-3">
              <div className="flex items-center gap-3">
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  className="text-gray-900 dark:text-zinc-50">
                  <path d="M4 7h16" />
                  <path d="M4 12h10" />
                  <path d="M4 17h13" />
                  <path d="M18 14l2 2-2 2" />
                </svg>
                <span className="text-base font-medium text-gray-900 dark:text-zinc-50 font-['Inter']">
                  Word Breaking
                </span>
              </div>

              <div className="flex items-center justify-between p-3 bg-gray-50 dark:bg-zinc-800 rounded-xl">
                <div className="flex-1 pr-4">
                  <p className="text-sm text-gray-700 dark:text-zinc-200 font-['Inter']">
                    {wordBreaking
                      ? "Break words with hyphens to fill each line completely"
                      : "Keep words whole, break only at spaces"}
                  </p>
                </div>
                <button
                  onClick={() => handleWordBreakingChange(!wordBreaking)}
                  className={`relative inline-flex h-7 w-12 items-center rounded-full transition-colors ${
                    wordBreaking ? "" : "bg-gray-300 dark:bg-zinc-600"
                  }`}
                  style={wordBreaking ? {backgroundColor: accentColor} : {}}
                  role="switch"
                  aria-checked={wordBreaking}>
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white shadow-sm transition-transform ${
                      wordBreaking ? "translate-x-6" : "translate-x-1"
                    }`}
                  />
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Tapped seven times in a row, the version turns developer mode on or off. */}
        <button
          type="button"
          onClick={onVersionTap}
          className="block mx-auto select-none text-xs text-zinc-400 dark:text-zinc-500">
          Version {manifest.version}
          {developerMode ? " · Developer mode" : ""}
        </button>
      </MiniappColumn>
    </div>
  )
}
