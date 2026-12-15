/**
 * The account on a miniapp's home screen, the same in every miniapp that sells a plan (Mentra Call, Docs): the
 * account's initials at the top left, which open a sheet with the account's name, its plan (paid and unlimited, the
 * free trial and its end, or what's left of the free allowance and when it's back) and the way to Settings. Never a
 * price or a way to buy. Only the counted thing ("calls", "sessions") and the paid plan's name differ.
 */
import type {ReactNode} from "react"

import {AlertIcon, ChevronRightIcon, InfinityIcon, SettingsIcon} from "./icons"
import {useMiniappUiStyles} from "./miniappUiStyles"
import {Sheet, useSheetDismiss} from "./Sheet"

/**
 * The person's plan, as the sheet shows it:
 * - `unlimited`: the paid plan (`product`, such as "Unlimited Plan" or "Docs Pro Plan");
 * - `trial`: the free trial, unlimited until `endsAt` (when known);
 * - `allowance`: `remaining` of `limit` free uses, back to `limit` at `resetsAt`, each `period` (a week by default).
 */
export type PlanStatus =
  | {kind: "unlimited"; product: string}
  | {kind: "trial"; endsAt?: string}
  | {kind: "allowance"; limit: number; remaining: number; resetsAt: string; period?: "week" | "day"}

/** What a plan counts, plural: "calls", "sessions". */
export type PlanNoun = string

/** A name's initials: the first and last words' first letters; "?" for none. */
export function initials(name: string | null | undefined): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return "?"
  const first = parts[0]![0] ?? ""
  const last = parts.length > 1 ? (parts[parts.length - 1]![0] ?? "") : ""
  return (first + last).toUpperCase()
}

export function Avatar({
  name,
  initials: given,
  size = 36,
  muted = false,
}: {
  /** The person's name, shown as its initials. */
  name?: string | null
  /** The initials themselves, when that is all there is: shown as they are. */
  initials?: string
  size?: number
  muted?: boolean
}) {
  useMiniappUiStyles()
  return (
    <span
      className={`mentra-avatar ${muted ? "muted" : ""}`}
      style={{width: size, height: size, fontSize: Math.round(size * 0.38)}}
      aria-hidden="true">
      {given || initials(name)}
    </span>
  )
}

/**
 * The home screen's top left: the account's initials and the miniapp's name, one button that opens the account sheet.
 * The capsule owns the top right, so Settings lives behind this.
 */
export function AccountButton({
  name,
  label,
  muted,
  onPress,
}: {
  name: string | null | undefined
  /** The miniapp's name, beside the initials. */
  label: string
  muted?: boolean
  onPress: () => void
}) {
  useMiniappUiStyles()
  return (
    <button type="button" className="mentra-account-button" aria-label="Account and settings" onClick={onPress}>
      <Avatar name={name} size={34} muted={muted} />
      <strong>{label}</strong>
    </button>
  )
}

/** Out of the free allowance until it's back. */
export const allowanceUsed = (status: PlanStatus | null | undefined): boolean =>
  status?.kind === "allowance" && status.remaining <= 0

const date = (iso: string) => new Date(iso).toLocaleDateString([], {month: "short", day: "numeric"})
/** When an allowance is back: a weekday and a time (a reset at 00:00 UTC is the evening before in the Americas). */
const when = (iso: string) =>
  new Date(iso).toLocaleString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })

/** The sheet's two lines for a plan: what it is, then its detail. */
export function planLines(status: PlanStatus, noun: PlanNoun): {title: string; detail?: string} {
  if (status.kind === "unlimited") return {title: status.product, detail: `Unlimited ${noun}`}
  if (status.kind === "trial")
    return {
      title: "Free trial",
      // The plan, not the counted thing: the trial is everything the paid plan is, until it ends.
      detail: status.endsAt ? `Unlimited plan until ${date(status.endsAt)}` : "Unlimited plan",
    }
  const span = status.period === "day" ? "today" : "this week"
  if (allowanceUsed(status))
    return {title: `You're out of free ${noun}`, detail: `${status.limit} more on ${when(status.resetsAt)}`}
  return {
    title: `${status.remaining} of ${status.limit} free ${noun} left ${span}`,
    detail: `Back to ${status.limit} on ${when(status.resetsAt)}`,
  }
}

/** One dot per use of a small allowance, filled for each left. */
function Dots({limit, remaining}: {limit: number; remaining: number}) {
  if (limit <= 0 || limit > 10) return null
  return (
    <span className="mentra-plan-dots" aria-hidden="true">
      {Array.from({length: limit}, (_, index) => (
        <i key={index} className={index < remaining ? "left" : ""} />
      ))}
    </span>
  )
}

/** The plan on the account sheet. */
export function PlanCard({status, noun}: {status: PlanStatus; noun: PlanNoun}) {
  useMiniappUiStyles()
  const {title, detail} = planLines(status, noun)
  const out = allowanceUsed(status)
  return (
    <div className={`mentra-plan-card ${out ? "out" : ""}`} role="status">
      {status.kind === "allowance" && !out ? null : (
        <span className="mentra-plan-icon">{out ? <AlertIcon /> : <InfinityIcon />}</span>
      )}
      <div>
        <strong>{title}</strong>
        {detail ? <span className="mentra-plan-detail">{detail}</span> : null}
        {status.kind === "allowance" && !out ? <Dots limit={status.limit} remaining={status.remaining} /> : null}
      </div>
    </div>
  )
}

/** Slides the sheet away, then opens Settings, so going back finds Home without it. */
function SettingsRow({onSettings}: {onSettings: () => void}) {
  const dismiss = useSheetDismiss()
  return (
    <button type="button" className="mentra-account-settings" onClick={() => dismiss(onSettings)}>
      <SettingsIcon />
      <span>Settings</span>
      <ChevronRightIcon />
    </button>
  )
}

/**
 * Opened from the initials on Home: the account's name, its plan (none while it isn't known) and Settings. `details`
 * go under the name (an email, a sign-in chip: `AccountDetail`, `AccountChip`).
 */
export function AccountSheet({
  name,
  status,
  noun,
  details,
  onSettings,
  onClose,
}: {
  name: string | null | undefined
  status: PlanStatus | null | undefined
  noun: PlanNoun
  details?: ReactNode
  onSettings: () => void
  onClose: () => void
}) {
  return (
    <Sheet
      title={name || "Your account"}
      logLabel="Account"
      onClose={onClose}
      leading={<Avatar name={name} size={64} />}
      className="mentra-account-sheet">
      {details}
      {status ? <PlanCard status={status} noun={noun} /> : null}
      <SettingsRow onSettings={onSettings} />
    </Sheet>
  )
}

/** A line under the account's name: its email. */
export const AccountDetail = ({children}: {children: ReactNode}) => <p className="mentra-account-detail">{children}</p>

/** A chip under the account's name: how it signed in. */
export const AccountChip = ({children}: {children: ReactNode}) => <p className="mentra-account-chip">{children}</p>
