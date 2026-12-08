export {HardwareType, HardwareRequirementLevel} from "@mentra/miniapp/hardware"

export enum DeviceTypes {
  NONE = "None",
  SIMULATED = "Simulated Glasses",
  AR99 = "AR99",
  G1 = "Even Realities G1",
  G2 = "Even Realities G2",
  LIVE = "Mentra Live",
  LIVE_2 = "Mentra Live 2",
  /** A Mentra product this app does not implement. Shown in the scan list; not pairable. */
  UNSUPPORTED = "Unsupported Mentra",
  MACH1 = "Mentra Mach1",
  Z100 = "Vuzix Z100",
  NEX = "Mentra Display",
  FRAME = "Brilliant Frame",
  NIMO = "NIMO",
}

/**
 * Mentra Live and Mentra Live 2 share the pairing flow, settings and Bluetooth code; only the model
 * name, capability profile and picker entry differ. Ask this instead of comparing with DeviceTypes.LIVE.
 */
export function isMentraLive(model: string | null | undefined): boolean {
  return model === DeviceTypes.LIVE || model === DeviceTypes.LIVE_2
}

/**
 * A Bluetooth name from before model IDs. `MentraLive2_` is not legacy: shipped apps list every
 * name starting with `mentra_live`, so Live 2 uses a different prefix, and that prefix is not a
 * way to discover a product.
 */
export function isLegacyMentraLiveName(name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed) return false
  return (
    trimmed === "Xy_A" ||
    trimmed.startsWith("XyBLE_") ||
    trimmed.startsWith("XyBT_") ||
    trimmed.startsWith("MENTRA_LIVE_BLE") ||
    trimmed.startsWith("MENTRA_LIVE_BT") ||
    trimmed.toLowerCase().startsWith("mentra_live_")
  )
}

/**
 * The model a stored Mentra Live Bluetooth name belongs to, when no advertisement is available
 * (a bonded device). `MentraLive2_` is Live 2 because that is the name this app stored. A legacy
 * name is Live 1. Any other name is not a product: callers must not treat it as Mentra Live.
 */
export function mentraLiveModelForName(name: string): DeviceTypes.LIVE | DeviceTypes.LIVE_2 | null {
  const trimmed = name.trim()
  if (/^mentralive2_/i.test(trimmed)) return DeviceTypes.LIVE_2
  if (isLegacyMentraLiveName(trimmed)) return DeviceTypes.LIVE
  return null
}

export enum ControllerTypes {
  R1 = "Even Realities R1",
}
