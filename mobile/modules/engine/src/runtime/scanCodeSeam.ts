import type {CodeType, ScanCodeOptions, ScanCodeResult} from "./bootstrap"

export class ScanCodeNotConfiguredError extends Error {
  readonly code = "NOT_IMPLEMENTED"
  constructor() {
    super("Code scanning is not configured on this host. Reload the Mentra App and try again.")
    this.name = "ScanCodeNotConfiguredError"
  }
}

export class InvalidCodeTypesError extends Error {
  readonly code = "INVALID_ARGUMENT"
  constructor(message: string) {
    super(message)
    this.name = "InvalidCodeTypesError"
  }
}

/** Every kind of code the scanner reads. */
export const CODE_TYPES: readonly CodeType[] = [
  "qr",
  "aztec",
  "datamatrix",
  "pdf417",
  "ean13",
  "ean8",
  "upc_a",
  "upc_e",
  "code39",
  "code93",
  "code128",
  "itf14",
  "codabar",
]

function codeTypes(value: unknown): CodeType[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new InvalidCodeTypesError("types must name at least one kind of code.")
  }
  const unknown = value.filter((type) => !CODE_TYPES.includes(type as CodeType))
  if (unknown.length > 0) {
    throw new InvalidCodeTypesError(
      `Unknown code types ${JSON.stringify(unknown)}. Expected some of ${CODE_TYPES.join(", ")}.`,
    )
  }
  return [...new Set(value as CodeType[])]
}

/**
 * `miniapp_scan_code`: the scanner for the kinds of code the request names. `miniapp_scan_qr`, the
 * QR-only request of 3.4 miniapps (`legacyQr`), is the same scanner for QR codes, answered as 3.4 expects.
 */
export async function invokeScanCodeSeam(
  scanCode: ((options: ScanCodeOptions) => Promise<ScanCodeResult>) | undefined,
  payload: Record<string, unknown> = {},
  legacyQr = false,
): Promise<ScanCodeResult | {data: string}> {
  if (!scanCode) throw new ScanCodeNotConfiguredError()
  const result = await scanCode({
    types: legacyQr ? ["qr"] : codeTypes(payload.types),
    title: typeof payload.title === "string" ? payload.title : undefined,
    hint: typeof payload.hint === "string" ? payload.hint : undefined,
  })
  return legacyQr && "data" in result ? {data: result.data} : result
}
