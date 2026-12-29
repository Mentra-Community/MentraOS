import {useEffect} from "react"
import {ScrollText} from "lucide-react"
import {MiniappHeader, useCapsuleAction, useColorScheme, useHistoryState, useSafeArea} from "@mentra/miniapp/ui"

import {ScriptView} from "./components/ScriptView"
import {SettingsView} from "./components/SettingsView"
import {useDeveloperMode} from "./hooks/useDeveloperMode"
import {useTeleprompter} from "./hooks/useTeleprompter"
import {HEADER_FROM, HEADER_TO} from "./lib/theme"

type Page = "script" | "settings"

/** The header's colour: the band on a phone, the icon's tile where the Mentra App draws no band. */
const HEADER_COLOR = `linear-gradient(90deg, ${HEADER_FROM}, ${HEADER_TO})`

/**
 * App — the WebView root for the teleprompter miniapp.
 *
 * The background JSContext owns all teleprompter logic; this UI is a thin
 * control surface over the channel bus. One screen, the Script cockpit
 * (preview + transport + editor), with Settings behind the capsule's gear.
 */
export function App() {
  const [page, setPage] = useHistoryState<Page>("page", "script")
  // The `ui_navigate` action (e.g. Mentra AI on "teleprompter settings"): the route sent while this screen is up, or
  // the one queued before it loaded. See background/uiNavigate.ts.
  useEffect(() => {
    const show = (route: string) => setPage(route === "/settings" ? "settings" : "script")
    const off = mentra.on("ui:navigate", ({route}) => show(route))
    mentra.request("ui:take-navigate", undefined).then(
      (queued) => queued && show(queued.route),
      () => {},
    )
    return off
  }, [setPage])
  const scheme = useColorScheme()
  const {insets} = useSafeArea()

  // Mirror the host-reported color scheme onto <html> so `.dark` CSS variable
  // overrides and Tailwind `dark:` variants activate together.
  useEffect(() => {
    document.documentElement.classList.toggle("dark", scheme === "dark")
  }, [scheme])
  const {developerMode, onVersionTap} = useDeveloperMode()
  const tp = useTeleprompter()
  useCapsuleAction(page === "script" ? {icon: "settings", label: "Settings", onPress: () => setPage("settings")} : null)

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
        <MiniappHeader title="Settings" color={HEADER_COLOR} onBack={() => setPage("script")} />
      ) : (
        <MiniappHeader
          title="Teleprompter"
          icon={<ScrollText strokeWidth={2.2} />}
          color={HEADER_COLOR}
          right={
            <span
              className={`w-2.5 h-2.5 rounded-full bg-current transition-opacity ${
                tp.connected ? "opacity-100" : "opacity-40"
              }`}
              title={tp.connected ? "Connected" : "Connecting…"}
            />
          }
        />
      )}

      <div className="flex-1 min-h-0 overflow-hidden">
        {!tp.settings ? (
          <div className="flex items-center justify-center h-full">
            <p className="text-zinc-400 dark:text-zinc-500 text-sm">Loading…</p>
          </div>
        ) : page === "settings" ? (
          <SettingsView
            settings={tp.settings}
            onSetWpm={tp.setWpm}
            onSetLines={tp.setLines}
            onSetWidth={tp.setWidth}
            onSetAutoRestart={tp.setAutoRestart}
            onSetShowTimecode={tp.setShowTimecode}
            developerMode={developerMode}
            onVersionTap={onVersionTap}
          />
        ) : (
          <ScriptView
            settings={tp.settings}
            status={tp.status}
            onSetScript={tp.setScript}
            onPlay={tp.play}
            onPause={tp.pause}
            onRestart={tp.restart}
            onSeek={tp.seek}
            onNudge={tp.nudge}
            onSetVoiceFollow={tp.setVoiceFollow}
          />
        )}
      </div>

      {developerMode && tp.status && (
        <div className="w-full px-4 py-1.5 bg-zinc-900 text-zinc-300 text-[11px] font-mono flex items-center justify-between">
          <span>
            w {tp.status.wordIndex}/{tp.status.totalWords} · ln {tp.status.topLine}/{tp.status.totalLines}
          </span>
          <span>
            {tp.status.state}
            {tp.status.voiceMode ? " · voice" : " · timed"} · disp {tp.status.hasDisplay ? "1" : "0"}
          </span>
        </div>
      )}
    </div>
  )
}

export default App
