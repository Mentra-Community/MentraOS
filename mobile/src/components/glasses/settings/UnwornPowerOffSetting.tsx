import {useEffect, useState} from "react"
import {View} from "react-native"

import BluetoothSdk from "@mentra/bluetooth-sdk-internal"
import type {WearStateEvent} from "@mentra/bluetooth-sdk-internal"
import {SETTINGS, useSetting} from "@mentra/engine"

import {Text} from "@/components/ignite"
import ToggleSetting from "@/components/settings/ToggleSetting"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n/translate"

const POLL_MS = 10_000

function formatRemaining(elapsedMs: number, timeoutMs: number): string {
  const remainingSec = Math.max(0, Math.ceil((timeoutMs - elapsedMs) / 1000))
  const minutes = Math.floor(remainingSec / 60)
  const seconds = remainingSec % 60
  return `${minutes}:${seconds.toString().padStart(2, "0")}`
}

function statusLine(status: WearStateEvent | null): {worn: string; timer: string} {
  if (!status) return {worn: "Unknown", timer: "Waiting for the glasses…"}
  const worn = status.worn ? "Worn" : "Not worn"
  if (status.elapsedMs == null || status.timeoutMs == null) {
    return {worn, timer: "Timer unavailable on this firmware"}
  }
  if (status.enabled === false) return {worn, timer: "Auto-off is off"}
  if (!status.armed || status.worn) return {worn, timer: "Timer idle"}
  const remaining = formatRemaining(status.elapsedMs, status.timeoutMs)
  return {worn, timer: status.inhibited ? `Powers off in ${remaining} (held)` : `Powers off in ${remaining}`}
}

/**
 * Super Mode controls for wear detection and the 20-minute unworn shutdown, two settings the
 * glasses keep apart (switch types 11 and 12), plus a live readout of the shutdown timer.
 */
export function UnwornPowerOffSetting() {
  const {theme} = useAppTheme()
  const [wearDetection, setWearDetection] = useSetting<boolean>(SETTINGS.wear_detection_enabled.key)
  const [powerOff, setPowerOff] = useSetting<boolean>(SETTINGS.unworn_power_off_enabled.key)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [status, setStatus] = useState<WearStateEvent | null>(null)
  const line = statusLine(status)

  useEffect(() => {
    const sub = BluetoothSdk.addListener("wear_state", (event: WearStateEvent) => {
      setStatus(event)
    })
    const poll = () => {
      void BluetoothSdk.queryWearState().catch(() => undefined)
    }
    poll()
    const timer = setInterval(poll, POLL_MS)
    return () => {
      sub.remove()
      clearInterval(timer)
    }
  }, [])

  const save = async (set: (value: boolean) => ReturnType<typeof setPowerOff>, value: boolean) => {
    setSaving(true)
    setSaveError(null)
    setStatus(null)
    try {
      const result = await set(value)
      if (result.is_error()) throw result.error
      await BluetoothSdk.queryWearState()
    } catch {
      setSaveError(translate("deviceSettings:wearSettingSaveError"))
    } finally {
      setSaving(false)
    }
  }

  return (
    <View className="gap-2">
      <ToggleSetting
        testID={`glasses.wearDetection.${wearDetection ? "on" : "off"}`}
        label={translate("deviceSettings:wearDetection")}
        subtitle={translate("deviceSettings:wearDetectionSubtitle")}
        value={!!wearDetection}
        disabled={saving}
        onValueChange={(value) => save(setWearDetection, value)}
        isFirst
      />
      <ToggleSetting
        testID={`glasses.unwornPowerOff.${powerOff ? "on" : "off"}`}
        label={translate("deviceSettings:unwornPowerOff")}
        subtitle={translate("deviceSettings:unwornPowerOffSubtitle")}
        value={!!powerOff}
        disabled={saving}
        onValueChange={(value) => save(setPowerOff, value)}
        isLast
      />
      <Text text={line.worn} className="text-text text-sm" />
      <Text
        testID="glasses.unwornPowerOff.status"
        text={saveError ?? line.timer}
        style={{color: theme.colors.textDim}}
        className="text-sm"
      />
      <Text
        text={translate("deviceSettings:wearStatusHint")}
        style={{color: theme.colors.textDim}}
        className="text-xs"
      />
    </View>
  )
}
