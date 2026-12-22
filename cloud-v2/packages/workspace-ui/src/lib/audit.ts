/**
 * Audit events in words.
 *
 * Each event becomes one sentence about what happened and to whom ("Invited jamie@acme.test as
 * Member"), without who did it: the panel names the actor beside it. Roles are capitalised, dates
 * formatted, lists written out, and internal ids left out. Events recorded before Core named their
 * subject (no `target.email`) still read sensibly ("Revoked an invitation (Member)"). An action this UI
 * does not know shows its readable changes instead.
 */

import {
  MEMBER_POLICY_CHANGED_ACTION,
  MEMBER_POLICY_KEYS,
  OWNS_MINIAPPS_HOLD_REASON,
  WORKSPACE_ROLES,
  type AuditEventView,
  type WorkspaceRole,
} from "@mentra/workspace-contract";
import { ROLE_LABELS } from "../roles";
import { MEMBER_POLICY_COPY } from "../strings/member-policy";
import { formatDate, formatDateTime } from "./format";

/** A sentence in runs; `strong` marks the names in it (people, workspaces, keys, roles). */
export type AuditText = Array<string | { strong: string }>;

export interface AuditDescription {
  summary: AuditText;
  /** Further facts, one short sentence each. */
  notes: string[];
}

type Snapshot = Record<string, unknown>;

const ACTION_LABELS: Record<string, string> = {
  "workspace.created": "Workspace created",
  "workspace.renamed": "Workspace renamed",
  [MEMBER_POLICY_CHANGED_ACTION]: "Member settings changed",
  "workspace.deleted": "Workspace deleted",
  "workspace.deletion_hold_set": "Deletion hold set",
  "workspace.deletion_hold_cleared": "Deletion hold cleared",
  "membership.added": "Member added",
  "membership.role_changed": "Role changed",
  "membership.removed": "Member removed",
  "membership.left": "Member left",
  "membership.ownership_recovered": "Ownership recovered",
  "membership.merged_duplicate": "Duplicate membership merged",
  "membership.claimed": "Migrated membership claimed at sign-in",
  "invitation.created": "Invitation sent",
  "invitation.accepted": "Invitation accepted",
  "invitation.revoked": "Invitation revoked",
  "credential.created": "Key created",
  "credential.revoked": "Key revoked",
  "credential.scopes_changed": "Key permissions changed",
  "license.written": "Subscriptions bought or changed",
  "license.ended": "Subscriptions ended",
  "seat.assigned": "Subscription assigned",
  "seat.released": "Subscription released",
  "company_sign_in.connected": "Company sign-in connected",
  "company_sign_in.reconnected": "Company sign-in reconnected",
  "company_sign_in.disconnected": "Company sign-in disconnected",
  "company_sign_in.intune_approved": "Intune app protection approved",
  "company_sign_in.require_microsoft_changed": "Microsoft sign-in requirement changed",
  "company_sign_in.allowed_back": "Allowed back through company sign-in",
};

/** A membership that company sign-in made, when the organization's admin connected or a person first signed in. */
const VIA_COMPANY_SIGN_IN = "Through company sign-in with Microsoft.";

/** A removal that keeps a company person out: their company sign-in no longer adds them back. */
const KEPT_OUT_OF_COMPANY_SIGN_IN = "Company sign-in won't add them back until they're invited again or allowed back.";

/** A readable name for an audit action; an action this UI does not know shows as its raw name. */
export function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Who did it, in words. An operator key is named by its name (its id when an older Core sent none) and the
 * person who created it, who answers for what it does: "Key Sales tooling, created by alex@acme.test".
 */
export function actorLabel(actor: AuditEventView["actor"]): string {
  switch (actor.kind) {
    case "user":
      return actor.email ?? "A user";
    case "credential": {
      const name = actor.credentialName?.trim() || actor.credentialId;
      const key = name ? `Key ${name}` : "A key";
      return actor.email ? `${key}, created by ${actor.email}` : key;
    }
    case "service": {
      const service = actor.service ? `${capitalize(actor.service)} service` : "A service";
      return actor.email ? `${service}, for ${actor.email}` : service;
    }
    case "system":
      return "System";
  }
}

/** The sentence as plain text, for labels and tests. */
export function plainText(text: AuditText): string {
  return text.map((run) => (typeof run === "string" ? run : run.strong)).join("");
}

const strong = (value: string) => ({ strong: value });
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const isRole = (value: unknown): value is WorkspaceRole =>
  typeof value === "string" && (WORKSPACE_ROLES as readonly string[]).includes(value);
const role = (value: unknown): string | null => (isRole(value) ? ROLE_LABELS[value] : null);
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
const count = (value: unknown) => (Array.isArray(value) ? value.length : 0);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const sameAddress = (a: string | null, b: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const inParens = (value: string | null) => (value ? ` (${value})` : "");

/** What an ended membership took with it: the keys it created and the invitations it sent. */
function endedNotes(after: Snapshot): string[] {
  const keys = count(after.revokedCredentialIds);
  const invitations = count(after.revokedInvitationIds);
  const parts = [
    keys ? plural(keys, "key", "keys") : null,
    invitations ? plural(invitations, "pending invitation", "pending invitations") : null,
  ].filter((part): part is string => part !== null);
  return parts.length ? [`Their ${parts.join(" and ")} ${keys + invitations === 1 ? "was" : "were"} revoked with it.`] : [];
}

/** The event as a sentence about what happened, plus any further facts worth a line. */
export function describeAuditEvent(event: AuditEventView): AuditDescription {
  const target: Snapshot = event.target ?? {};
  const before: Snapshot = event.before ?? {};
  const after: Snapshot = event.after ?? {};
  // Invitation events name the invited address in `target`; `invitation.created` always had it in `after`.
  const email = text(target.email) ?? text(after.email);
  const done = (summary: AuditText, notes: string[] = []): AuditDescription => ({ summary, notes });

  switch (event.action) {
    case "workspace.created": {
      const name = text(after.name);
      const created: AuditText = name ? ["Created the workspace ", strong(name)] : ["Created the workspace"];
      // Made for someone else (by an Organization Admin or a key), the event names its first Owner. A key's
      // `email` is its creator's, never the owner's, so a key's event always names the owner.
      const owner = text(target.email);
      const ownCreation = event.actor.kind === "user" && sameAddress(owner, text(event.actor.email));
      if (owner && !ownCreation) {
        return done([...created, " with ", strong(owner), " as ", strong(ROLE_LABELS.owner)]);
      }
      return done(created);
    }
    case "workspace.renamed": {
      const from = text(before.name);
      const to = text(after.name);
      if (from && to) return done(["Renamed the workspace from ", strong(from), " to ", strong(to)]);
      return done(to ? ["Renamed the workspace to ", strong(to)] : ["Renamed the workspace"]);
    }
    case MEMBER_POLICY_CHANGED_ACTION: {
      // One note per setting that changed, in the words of its switch.
      const notes = MEMBER_POLICY_KEYS.filter((key) => typeof after[key] === "boolean").map(
        (key) => `${MEMBER_POLICY_COPY[key].label}: turned ${after[key] ? "on" : "off"}.`,
      );
      return done(["Changed what members can do"], notes);
    }
    case "workspace.deleted": {
      const name = text(before.name);
      return done(name ? ["Deleted the workspace ", strong(name)] : ["Deleted the workspace"]);
    }
    case "workspace.deletion_hold_set": {
      // The panel names the service beside the sentence, so the sentence says only what holds the workspace.
      const reason = text(after.reason);
      const held = typeof after.count === "number" ? after.count : null;
      if (text(target.service) === "store" && reason === OWNS_MINIAPPS_HOLD_REASON) {
        // Events are append-only and an older one counted published miniapps only, so the sentence says
        // what the Store held the workspace for, and claims nothing about what it owned.
        const heldFor = held === null ? "its miniapps" : plural(held, "miniapp", "miniapps");
        return done([`Held the workspace from deletion for ${heldFor}`]);
      }
      const why = reason ? ` (${reason.replace(/_/g, " ")}${held === null ? "" : `: ${held}`})` : "";
      return done([`Held the workspace from deletion${why}`]);
    }
    case "workspace.deletion_hold_cleared":
      return done(["Stopped holding the workspace from deletion"]);
    case "membership.added": {
      const as = role(after.role);
      const asRole: AuditText = as ? [" as ", strong(as)] : [];
      const via = text(after.via) === "company_sign_in" ? [VIA_COMPANY_SIGN_IN] : [];
      // Joining by accepting an invitation, or by company sign-in, is recorded with the new member as the actor.
      if (email && !sameAddress(email, text(event.actor.email))) return done(["Added ", strong(email), ...asRole], via);
      return done(["Joined the workspace", ...asRole], via);
    }
    case "membership.role_changed": {
      const from = role(before.role);
      const to = role(after.role);
      const who: AuditText = email ? [strong(email)] : ["a member"];
      const via = text(after.via) === "company_sign_in" ? [VIA_COMPANY_SIGN_IN] : [];
      if (from && to) return done(["Changed ", ...who, " from ", strong(from), " to ", strong(to)], via);
      return done(["Changed the role of ", ...who], via);
    }
    case "company_sign_in.connected":
    case "company_sign_in.reconnected": {
      const again = event.action === "company_sign_in.reconnected" ? "Reconnected" : "Connected";
      const domain = text(after.domain);
      return done(
        domain
          ? [`${again} the Microsoft directory of `, strong(domain), " for company sign-in"]
          : [`${again} a Microsoft directory for company sign-in`],
      );
    }
    case "company_sign_in.disconnected": {
      const domain = text(after.domain);
      return done(
        domain ? ["Disconnected the Microsoft directory of ", strong(domain)] : ["Disconnected a Microsoft directory"],
        ["Its people can't sign in with Microsoft until it's connected again."],
      );
    }
    case "company_sign_in.intune_approved": {
      const domain = text(after.domain);
      return done(["Approved Intune app protection", ...(domain ? [" for ", strong(domain)] : [])]);
    }
    case "company_sign_in.require_microsoft_changed":
      if (typeof after.requireMicrosoftSignIn !== "boolean") return done(["Changed whether members must sign in with Microsoft"]);
      return done([
        after.requireMicrosoftSignIn
          ? "Required members to sign in with their organization's Microsoft account"
          : "Stopped requiring members to sign in with Microsoft",
      ]);
    case "membership.removed": {
      const who: AuditText = email ? [strong(email)] : ["a member"];
      const reason = text(after.endedReason) === "account_deleted" ? " because their account was deleted" : "";
      const keptOut = after.companySignInBlocked === true ? [KEPT_OUT_OF_COMPANY_SIGN_IN] : [];
      return done(["Removed ", ...who, `${inParens(role(before.role))}${reason}`], [...endedNotes(after), ...keptOut]);
    }
    case "company_sign_in.allowed_back": {
      const who: AuditText = email ? [strong(email)] : ["a removed member"];
      return done(["Allowed ", ...who, " back"], ["Their next company sign-in adds them to the workspace again."]);
    }
    case "membership.left":
      return done(
        [`Left the workspace${inParens(role(before.role))}`],
        [...endedNotes(after), ...(after.companySignInBlocked === true ? [KEPT_OUT_OF_COMPANY_SIGN_IN] : [])],
      );
    case "membership.ownership_recovered": {
      const was = role(before.role);
      const suffix = was ? ` (was ${was})` : "";
      if (email) return done(["Made ", strong(email), " an ", strong("Owner"), suffix]);
      return done([was ? "Made a member an " : "Added a new ", strong("Owner"), suffix]);
    }
    case "invitation.created": {
      const as = role(after.role);
      return done(["Invited ", email ? strong(email) : "someone", ...(as ? [" as ", strong(as)] : [])]);
    }
    case "invitation.accepted":
      if (email && !sameAddress(email, text(event.actor.email))) return done(["Accepted the invitation for ", strong(email)]);
      return done([email ? "Accepted the invitation" : "Accepted an invitation"]);
    case "invitation.revoked": {
      const which: AuditText = email ? ["the invitation for ", strong(email)] : ["an invitation"];
      const as = inParens(role(before.role));
      switch (text(after.reason)) {
        case "superseded":
          return done(["Replaced ", ...which, `${as} with a new one`]);
        case "inviter_account_deleted":
          return done(["Revoked ", ...which, `${as} because the inviter's account was deleted`]);
        default:
          return done(["Revoked ", ...which, as]);
      }
    }
    case "credential.created": {
      const name = text(target.name);
      const expires = text(after.expiresAt);
      const details = [keyAccess(after.scopes), expires ? `expires ${formatDate(expires)}` : null].filter(Boolean).join(", ");
      const suffix = details ? ` (${details})` : "";
      return done(name ? ["Created the key ", strong(name), suffix] : [`Created a key${suffix}`]);
    }
    case "credential.scopes_changed": {
      const name = text(target.name);
      const access = keyAccess(after.scopes);
      const which: AuditText = name ? ["the key ", strong(name)] : ["a key"];
      return done(access ? ["Changed ", ...which, ` to ${access}`] : ["Changed the permissions of ", ...which]);
    }
    case "credential.revoked": {
      const name = text(target.name);
      return done(name ? ["Revoked the key ", strong(name)] : ["Revoked a key"]);
    }
    default:
      return done([actionLabel(event.action)], readableChanges(event));
  }
}

/** A workspace key's stored access in words: "Read" or "Read/Write"; null for anything else (an older key's scopes). */
function keyAccess(scopes: unknown): string | null {
  const access = strings(scopes);
  if (access.length === 1 && access[0] === "read") return "Read";
  if (access.length === 2 && access[0] === "read" && access[1] === "write") return "Read/Write";
  return null;
}

// --- Changes, for actions without a sentence of their own and for the details ------------------------

/** Field names that are internal identifiers: shown only in the raw details. */
const INTERNAL_FIELD = /(^id$|Ids?$)/;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** Fields whose name is not the word a person reads: a license is one person's right to a product, so `seatsUsed` counts licenses assigned. */
const FIELD_LABELS: Record<string, string> = { seatsUsed: "Subscriptions assigned" };

/** "expiresAt" as "Expires at", "packageNames" as "Package names". */
function fieldLabel(field: string): string {
  return FIELD_LABELS[field] ?? capitalize(field.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase());
}

/** A value in words: roles capitalised, dates formatted, lists as lists; null for nothing at all. */
function readable(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    const items = value.map(readable).filter((item): item is string => item !== null);
    return items.length ? items.join(", ") : null;
  }
  if (typeof value === "string") {
    if (isRole(value)) return ROLE_LABELS[value];
    if (ISO_DATE_TIME.test(value)) return formatDateTime(value);
    return value.trim() ? value : null;
  }
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** What changed, readably: internal ids and unchanged fields left out, "X → Y", or just "Y" when it is new. */
export function readableChanges(event: Pick<AuditEventView, "before" | "after">): string[] {
  const before: Snapshot = event.before ?? {};
  const after: Snapshot = event.after ?? {};
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((field) => !INTERNAL_FIELD.test(field));
  const lines: string[] = [];
  for (const field of fields) {
    const from = readable(before[field]);
    const to = readable(after[field]);
    if (from === to) continue;
    const label = fieldLabel(field);
    if (from === null) lines.push(`${label}: ${to}`);
    else if (to === null) lines.push(`${label}: ${from} (removed)`);
    else lines.push(`${label}: ${from} → ${to}`);
  }
  return lines;
}

const raw = (value: unknown) => {
  if (value === null || value === undefined) return "none";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
};

/** The event as recorded: `field: value` for its target, `field: before → after` for each change. */
export function rawLines(event: Pick<AuditEventView, "target" | "before" | "after">): string[] {
  const target = Object.entries(event.target ?? {}).map(([field, value]) => `${field}: ${raw(value)}`);
  const before: Snapshot = event.before ?? {};
  const after: Snapshot = event.after ?? {};
  const changes = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((field) => raw(before[field]) !== raw(after[field]))
    .map((field) => `${field}: ${raw(before[field])} → ${raw(after[field])}`);
  return [...target, ...changes];
}
