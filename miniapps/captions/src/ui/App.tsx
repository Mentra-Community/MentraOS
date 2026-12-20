import {
  MiniappColumn,
  MiniappHeader,
  useCapsuleAction,
  useColorScheme,
  useHistoryState,
  useSafeArea,
} from "@mentra/miniapp/ui"

import {useEffect} from "react"

import CCIcon from "./assets/icons/path0.svg"
import {LanguageBar} from "./components/LanguageBar"
import {LanguageSelector} from "./components/LanguageSelector"
import {OfflineModelNotice} from "./components/OfflineModelNotice"
import {Settings} from "./components/Settings"
import {TranscriptList} from "./components/TranscriptList"
import {useDeveloperMode} from "./hooks/useDeveloperMode"
import {useSettings} from "./hooks/useSettings"
import {useTranscripts} from "./hooks/useTranscripts"

type Page = "captions" | "settings"

/**
 * App — the WebView root for the local captions miniapp.
 *
 * Identical layout/behavior to the cloud app's webview, with the transport
 * seam swapped: useSettings/useTranscripts now read/write the background
 * channel bus (mentra.on / mentra.send) instead of SSE + REST. The
 * @mentra/react useMentraAuth/frontendToken plumbing is gone — there is no
 * cross-origin backend to authenticate against in the local runtime.
 *
 * One screen, the transcript list under its language bar, with Settings
 * behind the capsule's gear and the language picker as a step on top of it.
 */
export function App() {
  const [page, setPage] = useHistoryState<Page>("page", "captions")
  const [showLanguageSelector, setShowLanguageSelector] = useHistoryState("languageSelector", false)
  // The `ui_navigate` action (e.g. Mentra AI on "captions settings"): the route sent while this screen is up, or the
  // one queued before it loaded. See background/uiNavigate.ts.
  useEffect(() => {
    const show = (route: string) => {
      setShowLanguageSelector(route === "/language")
      if (route !== "/language") setPage(route === "/settings" ? "settings" : "captions")
      else setPage("captions")
    }
    const off = mentra.on("ui:navigate", ({route}) => show(route))
    mentra.request("ui:take-navigate", undefined).then(
      (queued) => queued && show(queued.route),
      () => {},
    )
    return off
  }, [setPage, setShowLanguageSelector])
  const isDark = useColorScheme() === "dark"
  const {insets, sideColumn} = useSafeArea()
  const {developerMode, onVersionTap} = useDeveloperMode()
  const {
    settings,
    canPosition,
    offlineModelStatus,
    updateLanguage,
    updateHints,
    updateUseOfflineStt,
    updateDisplayLines,
    updateDisplayWidth,
    updateCaptionPosition,
    updateWordBreaking,
    updateCaptionTimeoutSeconds,
  } = useSettings()
  const {
    transcripts,
    connected,
    error,
    isRecording,
    toggleRecording,
    clearTranscripts,
    reconnect,
    displayPreview,
    cloudStatus,
  } = useTranscripts()

  useCapsuleAction(
    page === "captions" && !showLanguageSelector
      ? {icon: "settings", label: "Settings", onPress: () => setPage("settings")}
      : null,
  )

  const handleSaveLanguage = async (language: string, hints: string[]) => {
    await updateLanguage(language)
    await updateHints(hints)
    setShowLanguageSelector(false)
  }

  // Connection-status theming (baby blue when WS-connected, slate gray when
  // offline/unavailable, etc.) is a debug affordance — gate it behind
  // developer mode alongside the CloudStatusFooter below. Everyone else gets
  // the stable brand accent so the app bar/background don't flicker color with
  // cloud connectivity.
  const presentation = developerMode
    ? getCloudPresentation(cloudStatus, isDark)
    : {
        label: "",
        detail: "",
        accentColor: isDark ? "#365F5A" : "#6DAEA6",
        accentForeground: "#FFFFFF",
        dark: isDark,
      }

  // The logo keeps its own size on the header's band. Where the header is a title on the page instead, beside a
  // column at the side, it goes on the header's tile of the miniapp's colour.
  const logo = <img src={CCIcon} alt="CC" className="w-7 h-5" />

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
        <MiniappHeader
          title="Settings"
          color={presentation.accentColor}
          foreground={presentation.accentForeground}
          onBack={() => setPage("captions")}
        />
      ) : (
        <MiniappHeader
          title="Captions"
          color={presentation.accentColor}
          foreground={presentation.accentForeground}
          {...(sideColumn ? {icon: logo} : {left: logo})}
        />
      )}

      {error && <ConnectionError error={error} onReconnect={reconnect} />}

      {page === "captions" && !showLanguageSelector && (
        <LanguageBar
          connected={connected}
          accentColor={presentation.accentColor}
          accentForeground={presentation.accentForeground}
          settings={settings}
          onPress={() => setShowLanguageSelector(true)}
        />
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-h-0 overflow-hidden relative">
        {showLanguageSelector && settings ? (
          <LanguageSelector
            currentLanguage={settings.language}
            currentHints={settings.languageHints}
            accentColor={presentation.accentColor}
            accentForeground={presentation.accentForeground}
            onSave={handleSaveLanguage}
            onCancel={() => setShowLanguageSelector(false)}
          />
        ) : page === "settings" ? (
          <Settings
            settings={settings}
            canPosition={canPosition}
            offlineModelStatus={offlineModelStatus}
            displayPreview={displayPreview}
            accentColor={presentation.accentColor}
            accentForeground={presentation.accentForeground}
            onUpdateUseOfflineStt={updateUseOfflineStt}
            onUpdateDisplayLines={updateDisplayLines}
            onUpdateDisplayWidth={updateDisplayWidth}
            onUpdateCaptionPosition={updateCaptionPosition}
            onUpdateWordBreaking={updateWordBreaking}
            onUpdateCaptionTimeoutSeconds={updateCaptionTimeoutSeconds}
            developerMode={developerMode}
            onVersionTap={onVersionTap}
          />
        ) : (
          <div className="h-full flex flex-col">
            <MiniappColumn className="px-4 shrink-0">
              <OfflineModelNotice
                enabled={settings?.useOfflineStt === true}
                status={offlineModelStatus}
                className="mt-3"
              />
            </MiniappColumn>
            <div className="min-h-0 flex-1">
              <TranscriptList
                transcripts={transcripts}
                isRecording={isRecording}
                onToggleRecording={toggleRecording}
                onClearTranscripts={clearTranscripts}
                accentColor={presentation.accentColor}
              />
            </div>
          </div>
        )}
      </div>

      {developerMode && !showLanguageSelector && (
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
      label: "Offline captions",
      detail: "Using on-device speech",
      accentColor: "#3F3F46",
      accentForeground: "#FFFFFF",
      dark: true,
    }
  }
  if (status.audioTransport === "ws") {
    return {
      label: "Cloud captions",
      detail: "WebSocket audio",
      accentColor: isDark ? "#36586B" : "#A7CDE3",
      accentForeground: isDark ? "#FFFFFF" : "#1F2937",
      dark: isDark,
    }
  }
  if (status.audioTransport === "udp") {
    return {
      label: "Cloud captions",
      detail: "UDP audio",
      accentColor: isDark ? "#365F5A" : "#6DAEA6",
      accentForeground: "#FFFFFF",
      dark: isDark,
    }
  }
  if (status.status === "connecting" || status.status === "reconnecting") {
    return {
      label: "Cloud reconnecting",
      detail: "Waiting for captions",
      accentColor: "#52525B",
      accentForeground: "#FFFFFF",
      dark: true,
    }
  }
  return {
    label: "Cloud unavailable",
    detail: "Captions may use fallback",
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
          : "bg-white/90 dark:bg-zinc-900/90 border-zinc-200 dark:border-zinc-800 text-zinc-800 dark:text-zinc-200"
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
