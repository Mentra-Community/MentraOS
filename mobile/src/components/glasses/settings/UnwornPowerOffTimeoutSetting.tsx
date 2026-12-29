import {useEffect, useState} from "react"
import {View} from "react-native"

import BluetoothSdk from "@mentra/bluetooth-sdk"
import type {WearSettings} from "@mentra/bluetooth-sdk"

import {Text} from "@/components/ignite"
import SelectSetting from "@/components/settings/SelectSetting"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n"

const MINUTE_MS = 60_000
/** The glasses accept 1 minute to 24 hours. */
const MINUTES = [1, 2, 5, 10, 20, 30, 60, 120, 240, 480, 1440]

/** Whole minutes as minutes; any other value the glasses report, set by another app, in seconds. */
function timeoutLabel(ms: number): string {
  return ms % MINUTE_MS === 0
    ? translate("deviceSettings:unwornPowerOffTimeoutMinutes", {count: ms / MINUTE_MS})
    : translate("deviceSettings:unwornPowerOffTimeoutSeconds", {count: Math.round(ms / 1000)})
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes("out_of_range")) return translate("deviceSettings:unwornPowerOffTimeoutOutOfRange")
  if (message.includes("unsupported")) return translate("deviceSettings:unwornPowerOffTimeoutNeedsFirmware")
  return translate("deviceSettings:unwornPowerOffTimeoutSaveError")
}

/**
 * Super Mode: how long Mentra Live stays on unworn before it powers off. The glasses keep the
 * value; this screen reads what they report and sends a new one only when the person picks it,
 * never on connect. Shown in minutes, sent in milliseconds.
 */
export function UnwornPowerOffTimeoutSetting() {
  const {theme} = useAppTheme()
  const [settings, setSettings] = useState<WearSettings | null>(null)
  const [pendingMs, setPendingMs] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let mounted = true
    let heard = false
    const sub = BluetoothSdk.addListener("wear_settings", (next: WearSettings) => {
      heard = true
      setSettings(next)
    })
    BluetoothSdk.getWearSettings()
      .then((next) => {
        if (mounted && !heard) setSettings(next)
      })
      .catch(() => undefined)
    return () => {
      mounted = false
      sub.remove()
    }
  }, [])

  const supported = settings?.supported.unwornPowerOffTimeout === true
  const reportedMs = settings?.unwornPowerOffTimeoutMs ?? null
  const shownMs = pendingMs ?? reportedMs
  // The options in milliseconds, so a value another app set off the minute shows and stays as it is.
  const values = MINUTES.map((m) => m * MINUTE_MS)
  if (shownMs !== null && !values.includes(shownMs)) values.push(shownMs)
  const options = values.sort((a, b) => a - b).map((ms) => ({label: timeoutLabel(ms), value: String(ms)}))

  const choose = async (value: string) => {
    const ms = Number(value)
    if (!Number.isFinite(ms) || ms === reportedMs) return
    setError(null)
    setPendingMs(ms)
    try {
      await BluetoothSdk.setUnwornPowerOffTimeout(ms)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setPendingMs(null)
    }
  }

  const reported = !settings
    ? translate("deviceSettings:unwornPowerOffTimeoutWaiting")
    : reportedMs === null
      ? translate("deviceSettings:unwornPowerOffTimeoutNotReported")
      : translate("deviceSettings:unwornPowerOffTimeoutReported", {value: timeoutLabel(reportedMs)})

  return (
    <View className="gap-1">
      <View
        testID={`glasses.unwornPowerOffTimeout.${supported ? "enabled" : "disabled"}`}
        pointerEvents={supported ? "auto" : "none"}
        className={supported ? undefined : "opacity-50"}>
        <SelectSetting
          label={translate("deviceSettings:unwornPowerOffTimeout")}
          description={translate(
            supported
              ? "deviceSettings:unwornPowerOffTimeoutDescription"
              : "deviceSettings:unwornPowerOffTimeoutNeedsFirmware",
          )}
          value={shownMs === null ? "" : String(shownMs)}
          options={options}
          onValueChange={(value) => void choose(value)}
          isFirst
          isLast
        />
      </View>
      <Text
        testID="glasses.unwornPowerOffTimeout.reported"
        text={error ?? reported}
        style={{color: error ? theme.colors.tint : theme.colors.textDim}}
        className="text-sm"
      />
    </View>
  )
}
