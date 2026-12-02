import { useMutation, useQuery, useQueryClient, type QueryClient, type UseMutationOptions } from "@tanstack/react-query";
import { OPERATOR_KEY_SCOPES, type CredentialView, type OrganizationCapability } from "@mentra/workspace-contract";
import { Button as MentraButton, ConfirmDialog, expiryFromDateInput, KeySecretDialog, licenseStrings, useAsking } from "@mentra/workspace-ui";
import { Loader2, RefreshCcw } from "lucide-react";
import { useId, useReducer, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "../lib/api";

const PANEL = "rounded-[24px] border border-[#e0e4de] bg-white shadow-[0_1px_2px_rgba(20,21,27,0.06)]";

export const OPERATOR_KEYS_QUERY_KEY = ["admin-operator-keys"] as const;

/** Each scope's name in words, as the form and the list show it. */
export const SCOPE_LABELS: Record<string, string> = {
  "organization.workspaces.administer": "Administer every workspace",
  "organization.credentials.manage": "Manage keys and sign-in websites",
  "organization.incidents.read": "Read incident reports",
  "organization.supportProfiles.read": "Look up support profiles",
  "organization.fleet.administer": "Administer Fleet",
  "organization.licenses.read": "Read every license",
  "organization.registry.administer": "Administer the miniapp registry",
  "organization.licenses.grant": "Grant licenses",
};

/** What each scope lets a key do, under its name in the form. */
export const SCOPE_DESCRIPTIONS: Record<string, string> = {
  "organization.workspaces.administer":
    "List and create workspaces, make people Owners, and act as an Owner in any workspace: members, invitations, licenses and settings.",
  "organization.credentials.manage":
    "List and revoke operator keys, change or remove the websites that sign in with Mentra, and read the audit log.",
  "organization.incidents.read": "Read bug reports, feedback and automatic reports, with their logs.",
  "organization.supportProfiles.read": "Look up a person's support profile, devices and recent reports.",
  "organization.fleet.administer":
    "Read Fleet Management's organization views: the overview, devices and usage across every workspace. Not a workspace's Fleet pages.",
  "organization.licenses.read": "Read every license and the workspace that holds it.",
  "organization.registry.administer": "Search, export, register, archive and unarchive registry entries.",
  "organization.licenses.grant":
    "Give a workspace licenses of a product until a date, without a sale, for one paid some other way, and end such a grant early. Nothing is charged.",
};

/** A scope this page does not know yet shows as it is rather than disappearing. */
export function scopeLabel(scope: string): string {
  return SCOPE_LABELS[scope] ?? scope;
}

export interface CreateOperatorKeyInput {
  name: string;
  scopes: OrganizationCapability[];
  /** An ISO 8601 date-time. Omitted for a key that never expires. */
  expiresAt?: string;
}

export type CreateKeyFormResult = { ok: true; input: CreateOperatorKeyInput } | { ok: false; message: string };

/**
 * The request for what the form holds. Scopes go out in the order of `OPERATOR_KEY_SCOPES`, once each, and
 * only those: a key never carries a scope the server would refuse. An expiry that cannot be read is refused
 * rather than dropped, since dropping it would mint a key that never expires.
 */
export function parseCreateKeyForm(form: { name: string; scopes: readonly string[]; expires: string }): CreateKeyFormResult {
  const name = form.name.trim();
  if (!name) return { ok: false, message: "Enter a name for the key." };
  const scopes = OPERATOR_KEY_SCOPES.filter(scope => form.scopes.includes(scope));
  if (scopes.length === 0) return { ok: false, message: "Choose at least one scope." };
  const input: CreateOperatorKeyInput = { name, scopes };
  if (form.expires) {
    const expiresAt = expiryFromDateInput(form.expires);
    if (!expiresAt) return { ok: false, message: "Choose a valid expiry date." };
    input.expiresAt = expiresAt;
  }
  return { ok: true, input };
}

/**
 * Creates the key and hands its token to `reveal`, returning only the key's listing view. The token
 * therefore never becomes the result of the mutation that calls this, and so is never cached.
 */
export async function createOperatorKeyAndReveal(
  input: CreateOperatorKeyInput,
  reveal: (secret: { name: string; token: string }) => void,
): Promise<CredentialView> {
  const { credential, token } = await api<{ credential: CredentialView; token: string }>("/api/admin/organization/credentials", {
    method: "POST",
    body: input,
  });
  reveal({ name: credential.name, token });
  return credential;
}

/** `gcTime: 0` keeps the finished mutation out of the shared cache once the page lets go of it. */
export function createKeyMutationOptions(
  client: QueryClient,
  reveal: (secret: { name: string; token: string }) => void,
): UseMutationOptions<CredentialView, Error, CreateOperatorKeyInput> {
  return {
    mutationFn: input => createOperatorKeyAndReveal(input, reveal),
    gcTime: 0,
    onSettled: () => client.invalidateQueries({ queryKey: OPERATOR_KEYS_QUERY_KEY }),
  };
}

export type SecretState = { status: "hidden" } | { status: "shown"; name: string; token: string };
export type SecretAction = { type: "created"; name: string; token: string } | { type: "dismissed" };

/** `hidden` holds nothing; `shown` is the only state that holds the token, and `dismissed` drops it. */
export function secretReducer(_state: SecretState, action: SecretAction): SecretState {
  return action.type === "created" ? { status: "shown", name: action.name, token: action.token } : { status: "hidden" };
}

/** The one-time dialog while a token is held, and nothing otherwise. Only Done dismisses it. */
export function SecretGate({ secret, onDone }: { secret: SecretState; onDone(): void }) {
  return secret.status === "shown" ? <KeySecretDialog name={secret.name} token={secret.token} onDone={onDone} /> : null;
}

/**
 * The page. The one-time dialog is rendered outside the loading and error states of the list: it holds the
 * only copy of the token, so a refetch that fails must not take it off the screen. The token lives in the
 * `secret` state only, until Done: not in the query or mutation cache, not in a URL.
 */
export function OperatorKeysPage() {
  const client = useQueryClient();
  const [secret, dispatch] = useReducer(secretReducer, { status: "hidden" });
  const keys = useQuery({
    queryKey: OPERATOR_KEYS_QUERY_KEY,
    queryFn: () => api<{ items: CredentialView[] }>("/api/admin/organization/credentials"),
  });
  const create = useMutation(createKeyMutationOptions(client, revealed => dispatch({ type: "created", ...revealed })));
  const revoke = useMutation({
    mutationFn: (credentialId: string) =>
      api<void>(`/api/admin/organization/credentials/${encodeURIComponent(credentialId)}`, { method: "DELETE" }),
    gcTime: 0,
    onSettled: () => client.invalidateQueries({ queryKey: OPERATOR_KEYS_QUERY_KEY }),
  });
  const busy = create.isPending || revoke.isPending;
  const items = keys.data?.items;

  return (
    <div className="space-y-6">
      <section className={PANEL}>
        <div className="border-b border-[#eceeeb] p-5">
          <h2 className="text-xl font-bold">Create an operator key</h2>
          <p className="mt-1 text-sm text-[#68746d]">
            An operator key acts for this organization, not for a workspace. It can do what an Organization Admin can,
            as far as the scopes you choose allow. What it changes is recorded in the audit logs under its name and yours.
          </p>
          <p className="mt-2 text-sm text-[#68746d]">
            Keys can't create keys: no operator key, workspace key or website secret, so a leaked key can't outlast its
            revocation. A key works only while the Organization Admin who created it remains one, so create shared or
            automation keys from an admin who will stay.
          </p>
        </div>
        <div className="p-5">
          <CreateKeyForm
            busy={busy}
            error={create.error}
            onCreate={(input, onCreated) => create.mutate(input, { onSuccess: onCreated })}
          />
        </div>
      </section>

      <section className={PANEL}>
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#eceeeb] p-5">
          <div>
            <h2 className="text-xl font-bold">Operator keys</h2>
            <p className="mt-1 text-sm text-[#68746d]">Only the end of each key is shown. A key cannot be shown again after it is created.</p>
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="rounded-full"
            onClick={() => keys.refetch()}
            aria-label="Refresh operator keys"
            disabled={keys.isFetching}
          >
            <RefreshCcw className={`size-4 ${keys.isFetching ? "animate-spin" : ""}`} />
          </Button>
        </div>
        {items === undefined && keys.isError ? (
          <div className="p-5">
            <ErrorNotice error={keys.error} />
          </div>
        ) : items === undefined ? (
          <div role="status" className="flex items-center gap-3 p-5 text-[#68746d]">
            <Loader2 className="size-5 animate-spin" /> Loading operator keys
          </div>
        ) : items.length === 0 ? (
          <p className="p-5 text-sm text-[#68746d]">No operator keys yet.</p>
        ) : (
          <KeyTable
            keys={items}
            busy={busy}
            onRevoke={async credentialId => {
              create.reset();
              await revoke.mutateAsync(credentialId);
            }}
          />
        )}
      </section>

      <SecretGate secret={secret} onDone={() => dispatch({ type: "dismissed" })} />
    </div>
  );
}

function CreateKeyForm({
  busy,
  error,
  onCreate,
}: {
  busy: boolean;
  error: unknown;
  /** `onCreated` runs when the server accepted the key, so the form can clear itself. */
  onCreate(input: CreateOperatorKeyInput, onCreated: () => void): void;
}) {
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>([]);
  const [expires, setExpires] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const nameId = useId();
  const expiresId = useId();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = parseCreateKeyForm({ name, scopes, expires });
    if (!parsed.ok) {
      setFormError(parsed.message);
      return;
    }
    setFormError(null);
    onCreate(parsed.input, () => {
      setName("");
      setScopes([]);
      setExpires("");
    });
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="flex flex-wrap items-end gap-4">
        <div className="grid gap-1.5">
          <Label htmlFor={nameId}>Name</Label>
          <Input
            id={nameId}
            required
            maxLength={64}
            autoComplete="off"
            placeholder="Routine harness"
            className="w-64"
            value={name}
            onChange={event => setName(event.target.value)}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={expiresId}>Expires (optional)</Label>
          <Input
            id={expiresId}
            type="date"
            min={tomorrow()}
            className="w-44"
            value={expires}
            onChange={event => setExpires(event.target.value)}
          />
        </div>
      </div>
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">Scopes</legend>
        {OPERATOR_KEY_SCOPES.map(scope => (
          <label key={scope} className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              name="scope"
              value={scope}
              className="mt-0.5 size-4 shrink-0 accent-[#087d50]"
              checked={scopes.includes(scope)}
              onChange={event =>
                setScopes(current => (event.target.checked ? [...current, scope] : current.filter(held => held !== scope)))
              }
            />
            <span>
              <span className="font-medium">{scopeLabel(scope)}</span>
              {SCOPE_DESCRIPTIONS[scope] ? (
                <span className="block text-xs text-[#68746d]">{SCOPE_DESCRIPTIONS[scope]}</span>
              ) : null}
            </span>
          </label>
        ))}
      </fieldset>
      <Button type="submit" disabled={busy}>
        Create operator key
      </Button>
      {formError ? <ErrorNotice error={formError} /> : null}
      {error ? <ErrorNotice error={error} /> : null}
    </form>
  );
}

/** The keys, each with Revoke, which asks in a dialog that shows a refusal itself (`onRevoke` rejects with it). */
function KeyTable({ keys, busy, onRevoke }: { keys: CredentialView[]; busy: boolean; onRevoke(credentialId: string): Promise<void> }) {
  const ask = useAsking<CredentialView>(key => key.credentialId, busy);
  const asking = ask.asking;
  const t = licenseStrings.confirm;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="text-xs text-[#68746d]">
          <tr>
            <th className="px-5 py-3 font-medium">Key</th>
            <th className="py-3 pr-4 font-medium">Scopes</th>
            <th className="py-3 pr-4 font-medium">Expires</th>
            <th className="py-3 pr-4 font-medium">Last used</th>
            <th className="py-3 pr-5 font-medium">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[#eceeeb] border-t border-[#eceeeb]">
          {keys.map(key => (
            <tr key={key.credentialId} className="align-top">
              <td className="px-5 py-3">
                <div className="font-medium">{key.name}</div>
                <code className="text-xs text-[#68746d]">{key.display}</code>
                <div className="text-xs text-[#a0a3aa]">{createdBy(key)}</div>
              </td>
              <td className="py-3 pr-4">
                <div className="flex flex-wrap gap-1">
                  {key.scopes.map(scope => (
                    <span key={scope} className="rounded-full bg-[#f0f2ef] px-2.5 py-0.5 text-xs font-semibold text-[#4f5d54]">
                      {scopeLabel(scope)}
                    </span>
                  ))}
                </div>
              </td>
              <td className="py-3 pr-4">{key.expiresAt ? formatDate(key.expiresAt) : "Never"}</td>
              <td className="py-3 pr-4">{key.lastUsedAt ? formatDateTime(key.lastUsedAt) : "Never used"}</td>
              <td className="py-3 pr-5 text-right">
                <MentraButton
                  ref={ask.trigger(key.credentialId)}
                  type="button"
                  variant="destructive-secondary"
                  size="sm"
                  aria-label={`Revoke ${key.name}`}
                  disabled={busy}
                  onClick={() => ask.ask(key, keys)}
                >
                  Revoke
                </MentraButton>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {asking ? (
        <ConfirmDialog
          title={t.revokeKey.title(asking.name)}
          description={t.revokeKey.body}
          cancelLabel={t.cancel}
          confirmLabel={t.revokeKey.action}
          onConfirm={async () => {
            try {
              await onRevoke(asking.credentialId);
              return null;
            } catch (error) {
              // In this page's words for a refusal, as the notices around it.
              return error instanceof Error ? error.message : "Request failed";
            }
          }}
          onClose={ask.close}
        />
      ) : null}
    </div>
  );
}

function ErrorNotice({ error }: { error: unknown }) {
  return (
    <p role="alert" className="rounded-[14px] bg-[#fff3f1] p-3 text-sm text-[#a64235]">
      {typeof error === "string" ? error : error instanceof Error ? error.message : "Request failed"}
    </p>
  );
}

function createdBy(key: CredentialView): string {
  if (key.issuedByService) return `Issued by the ${key.issuedByService} service`;
  return key.createdByEmail ? `Created by ${key.createdByEmail}` : "";
}

/** Tomorrow as a `YYYY-MM-DD` value for the date field's `min`: an expiry must be in the future. */
function tomorrow(): string {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(undefined, { dateStyle: "medium" });
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
