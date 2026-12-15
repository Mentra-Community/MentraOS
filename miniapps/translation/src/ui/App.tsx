import {Languages} from "lucide-react"
import {useEffect} from "react"
import {
  MiniappColumn,
  MiniappHeader,
  useCapsuleAction,
  useColorScheme,
  useHistoryState,
  useSafeArea,
} from "@mentra/miniapp/ui"

import {Settings} from "./components/Settings"
import {TargetLanguageBar} from "./components/TargetLanguageBar"
import {TargetLanguageSelector} from "./components/TargetLanguageSelector"
import {TranslationList} from "./components/TranslationList"
import {useDeveloperMode} from "./hooks/useDeveloperMode"
import {useSettings} from "./hooks/useSettings"
import {useTranslations} from "./hooks/useTranslations"

type Page = "translation" | "settings"

/**
 * App — the WebView root for the local translation miniapp.
 *
 * Identical layout/behavior to the cloud app's webview, with the transport
 * seam swapped: useSettings/useTranslations now read/write the background
 * channel bus (mentra.on / mentra.send) instead of SSE + REST. The
 * @mentra/react useMentraAuth/frontendToken plumbing is gone — there is no
 * cross-origin backend to authenticate against in the local runtime.
 *
 * One screen, the translation list under its target language bar, with
 * Settings behind the capsule's gear and the target language picker as a
 * step on top of it.
 */
export function App() {
  const [page, setPage] = useHistoryState<Page>("page", "translation")
  const [showTargetLanguageSelector, setShowTargetLanguageSelector] = useHistoryState("languageSelector", false)
  // The `ui_navigate` action (e.g. Mentra AI on "translation settings"): the route sent while this screen is up, or
  // the one queued before it loaded. See background/uiNavigate.ts.
  useEffect(() => {
    const show = (route: string) => {
      setShowTargetLanguageSelector(route === "/language")
      if (route !== "/language") setPage(route === "/settings" ? "settings" : "translation")
    }
    const off = mentra.on("ui:navigate", ({route}) => show(route))
    mentra.request("ui:take-navigate", undefined).then(
      (queued) => queued && show(queued.route),
      () => {},
    )
    return off
  }, [setPage, setShowTargetLanguageSelector])
  const isDark = useColorScheme() === "dark"
  const {insets} = useSafeArea()
  const {developerMode, onVersionTap} = useDeveloperMode()
  const {
    settings,
    updateTargetLanguage,
    updateDisplayLines,
    updateDisplayWidth,
    updateWordBreaking,
    updateShowOriginalText,
    updateGlassesDisplayMode,
  } = useSettings()
  const {
    translations,
    connected,
    error,
    isRecording,
    toggleRecording,
    clearTranslations,
    reconnect,
    displayPreview,
    cloudStatus,
  } = useTranslations()
  useCapsuleAction(
    page === "translation" && !showTargetLanguageSelector
      ? {icon: "settings", label: "Settings", onPress: () => setPage("settings")}
      : null,
  )

  const handleSaveTargetLanguage = async (targetLanguage: string) => {
    await updateTargetLanguage(targetLanguage)
    setShowTargetLanguageSelector(false)
  }

  const presentation = getCloudPresentation(cloudStatus, isDark)
  // The header's colour: the band on a phone, the icon's tile where the Mentra App draws no band.
  const appBarBackground = isDark ? "#174A73" : "#2089F3"

  return (
    // Nothing between this root and the header clips: the header's band runs up under the status bar.
    <div
      className="w-screen h-screen flex flex-col overflow-hidden font-sans bg-zinc-100 dark:bg-zinc-950"
      style={{
        paddingTop: insets.top,
        paddingBottom: insets.bottom,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}>
      {page === "settings" ? (
        <MiniappHeader title="Settings" color={appBarBackground} onBack={() => setPage("translation")} />
      ) : (
        <MiniappHeader title="Translation" icon={<Languages />} color={appBarBackground} />
      )}

      {error && <ConnectionError error={error} onReconnect={reconnect} />}

      {page === "translation" && !showTargetLanguageSelector && (
        <TargetLanguageBar
          connected={connected}
          accentColor={presentation.accentColor}
          accentForeground={presentation.accentForeground}
          settings={settings}
          onPress={() => setShowTargetLanguageSelector(true)}
        />
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-h-0 overflow-hidden relative">
        {showTargetLanguageSelector && settings ? (
          <TargetLanguageSelector
            currentTargetLanguage={settings.targetLanguage}
            myLanguage={settings.myLanguage}
            accentColor={presentation.accentColor}
            accentForeground={presentation.accentForeground}
            onSave={handleSaveTargetLanguage}
            onCancel={() => setShowTargetLanguageSelector(false)}
          />
        ) : page === "settings" ? (
          <Settings
            settings={settings}
            displayPreview={displayPreview}
            accentColor={presentation.accentColor}
            accentForeground={presentation.accentForeground}
            onUpdateDisplayLines={updateDisplayLines}
            onUpdateDisplayWidth={updateDisplayWidth}
            onUpdateWordBreaking={updateWordBreaking}
            onUpdateShowOriginalText={updateShowOriginalText}
            onUpdateGlassesDisplayMode={updateGlassesDisplayMode}
            developerMode={developerMode}
            onVersionTap={onVersionTap}
          />
        ) : (
          <TranslationList
            translations={translations}
            isRecording={isRecording}
            onToggleRecording={toggleRecording}
            onClearTranslations={clearTranslations}
            accentColor={presentation.accentColor}
            showOriginalText={settings?.showOriginalText ?? true}
          />
        )}
      </div>

      {developerMode && !showTargetLanguageSelector && (
        <CloudStatusFooter
          label={presentation.label}
          detail={presentation.detail}
          accentColor={presentation.accentColor}
          accentForeground={presentation.accentForeground}
          dark={presentation.dark}
        />
      )}
    </div>
  )
}

export default App

function getCloudPresentation(
  cloudStatus: {status: string; audioTransport: string} | undefined,
  isDark: boolean,
): {
  label: string
  detail: string
  accentColor: string
  accentForeground: string
  dark: boolean
} {
  const status = cloudStatus ?? {status: "disconnected", audioTransport: "none"}
  if (status.audioTransport === "offline") {
    return {
      label: "Cloud unavailable",
      detail: "Translation needs cloud",
      accentColor: "#3F3F46",
      accentForeground: "#FFFFFF",
      dark: true,
    }
  }
  if (status.audioTransport === "ws") {
    return {
      label: "Cloud translation",
      detail: "WebSocket audio",
      accentColor: isDark ? "#285A7D" : "#A9D4FB",
      accentForeground: isDark ? "#FFFFFF" : "#1F2937",
      dark: isDark,
    }
  }
  if (status.audioTransport === "udp") {
    return {
      label: "Cloud translation",
      detail: "UDP audio",
      accentColor: isDark ? "#174A73" : "#2089F3",
      accentForeground: "#FFFFFF",
      dark: isDark,
    }
  }
  if (status.status === "connecting" || status.status === "reconnecting") {
    return {
      label: "Cloud reconnecting",
      detail: "Waiting for translation",
      accentColor: "#52525B",
      accentForeground: "#FFFFFF",
      dark: true,
    }
  }
  return {
    label: "Cloud unavailable",
    detail: "Translation needs cloud",
    accentColor: "#52525B",
    accentForeground: "#FFFFFF",
    dark: true,
  }
}

/** A lost connection to the miniapp's background, with a way to try again. */
function ConnectionError({error, onReconnect}: {error: string; onReconnect: () => void}) {
  return (
    <div className="w-full shrink-0 bg-amber-50 dark:bg-amber-950 border-b border-amber-200 dark:border-amber-900">
      <MiniappColumn className="px-4 py-2 flex justify-between items-center gap-2">
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <div className="w-2 h-2 rounded-full bg-amber-500 flex-shrink-0" />
          <span className="text-amber-800 dark:text-amber-200 text-sm font-medium truncate">{error}</span>
        </div>
        <button
          onClick={onReconnect}
          className="px-3 py-1 bg-amber-500 hover:bg-amber-600 text-white text-sm font-medium rounded-full flex-shrink-0 transition-colors">
          Retry
        </button>
      </MiniappColumn>
    </div>
  )
}

function CloudStatusFooter({
  label,
  detail,
  accentColor,
  accentForeground,
  dark,
}: {
  label: string
  detail: string
  accentColor: string
  accentForeground: string
  dark: boolean
}) {
  return (
    <div
      className={`w-full shrink-0 border-t ${
        dark
          ? "bg-zinc-900 border-zinc-800 text-white"
          : "bg-white/90 border-zinc-200 text-zinc-800 dark:bg-zinc-900/90 dark:border-zinc-800 dark:text-zinc-200"
      }`}>
      <MiniappColumn className="px-5 py-2 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="w-2.5 h-2.5 rounded-full flex-shrink-0"
            style={{backgroundColor: accentColor, border: dark ? undefined : `1px solid ${accentForeground}22`}}
          />
          <span className="text-sm font-semibold truncate">{label}</span>
        </div>
        <span
          className={`text-xs font-medium flex-shrink-0 ${dark ? "text-zinc-300" : "text-zinc-500 dark:text-zinc-400"}`}>
          {detail}
        </span>
      </MiniappColumn>
    </div>
  )
}
