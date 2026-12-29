import {useState} from "react"
import {View} from "react-native"

import BluetoothSdk from "@mentra/bluetooth-sdk"
import type {MicPickupMode} from "@mentra/bluetooth-sdk"
import {SETTINGS, engine, useSetting} from "@mentra/engine"

import {Text} from "@/components/ignite"
import ToggleSetting from "@/components/settings/ToggleSetting"
import {useAppTheme} from "@/contexts/ThemeContext"
import {useEngineSnapshot} from "@/hooks/useEngineSnapshot"
import {translate} from "@/i18n"

function errorText(error: unknown, connected: boolean): string {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes("unsupported")) {
    return translate(
      connected
        ? "microphoneSettings:voiceIsolationNeedsFirmware"
        : "microphoneSettings:voiceIsolationNeedsConnection",
    )
  }
  return translate("microphoneSettings:voiceIsolationSaveError")
}

/**
 * Mentra Live 2 voice isolation toggle (BES request `set_mic_pickup_mode`).
 * On = `"voice_isolation"` (default); off = `"everywhere"` (all three mics combined).
 * Only updates the saved UI state after the glasses confirm the mode.
 */
export function VoiceIsolationSetting() {
  const {theme} = useAppTheme()
  const [mode, setMode] = useSetting<MicPickupMode>(SETTINGS.mic_pickup_mode.key)
  const glassesStatus = useEngineSnapshot(engine.glasses.status, (onChange) => engine.glasses.onStatus(onChange))
  const connected = glassesStatus.state === "connected"
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const isolated = mode !== "everywhere"

  const onToggle = async (enabled: boolean) => {
    const nextMode: MicPickupMode = enabled ? "voice_isolation" : "everywhere"
    setSaving(true)
    setError(null)
    try {
      const confirmed = await BluetoothSdk.setMicPickupMode(nextMode)
      const saved = await setMode(confirmed)
      if (saved.is_error()) throw saved.error
    } catch (caught) {
      setError(errorText(caught, connected))
    } finally {
      setSaving(false)
    }
  }

  const hint = error ?? (!connected ? translate("microphoneSettings:voiceIsolationNeedsConnection") : null)

  return (
    <View className="gap-1">
      <ToggleSetting
        testID={`microphone.voiceIsolation.${isolated ? "on" : "off"}`}
        label={translate("microphoneSettings:voiceIsolationLabel")}
        subtitle={translate("microphoneSettings:voiceIsolationSubtitle")}
        value={isolated}
        disabled={!connected || saving}
        onValueChange={(enabled) => {
          void onToggle(enabled)
        }}
      />
      {hint && (
        <Text
          testID="microphone.voiceIsolation.status"
          text={hint}
          style={{color: error ? theme.colors.tint : theme.colors.textDim}}
          className="px-1 text-sm"
        />
      )}
    </View>
  )
}
