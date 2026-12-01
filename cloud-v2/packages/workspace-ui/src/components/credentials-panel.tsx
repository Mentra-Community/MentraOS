/**
 * Workspace credentials: the `msk_` keys that let CI and tools publish miniapps for a workspace.
 *
 * The token exists exactly once, in the response to its creation. It goes straight into this panel's
 * `secret` state, is shown in a dialog that only the Done button closes, and is gone when it does: it
 * is never in the query cache or the mutation cache, never in a URL, and the listing shows only each
 * credential's `display` (`msk_prod_…abcd`).
 */

import { useQuery } from "@tanstack/react-query";
import type { CredentialView } from "@mentra/workspace-contract";
import { useId, useReducer, useState, type FormEvent } from "react";
import type { CreateCredentialInput, WorkspaceApi } from "../api";
import { formatDate, formatDateTime } from "../lib/format";
import { credentialsQuery, useWorkspaceMutation, workspaceDetailQuery } from "../queries";
import { can, canCreateCredentials, canCreateSettingsKeys } from "../roles";
import { licenseStrings } from "../strings/licenses";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { ErrorNotice, Panel, QueryGate, Restricted } from "./common";
import { ConfirmDialog, useAsking } from "./confirm-dialog";
import { KeySecretDialog } from "./secret-dialog";

const TITLE = "Keys";
const DESCRIPTION = "Keys that let CI and tools publish miniapps for this workspace. A key acts as the person who created it.";

/** What a key that may also read and change the workspace's miniapp settings is created with. */
export const SETTINGS_KEY_SCOPES = ["miniapps.publish", "fleet.read", "miniapps.assign"];

// --- The one-time secret -----------------------------------------------------

export type SecretState = { status: "hidden" } | { status: "shown"; name: string; token: string };
export type SecretAction = { type: "created"; name: string; token: string } | { type: "dismissed" };

/** `hidden` holds nothing; `shown` is the only state that holds the token, and `dismissed` drops it. */
export function secretReducer(_state: SecretState, action: SecretAction): SecretState {
  return action.type === "created"
    ? { status: "shown", name: action.name, token: action.token }
    : { status: "hidden" };
}

/**
 * Creates the credential and hands its token to `reveal`, returning only the credential's listing view.
 * The token therefore never becomes the result of the mutation that calls this.
 */
export async function createCredentialAndReveal(
  api: WorkspaceApi,
  workspaceId: string,
  input: CreateCredentialInput,
  reveal: (secret: { name: string; token: string }) => void,
): Promise<CredentialView> {
  const { credential, token } = await api.createCredential(workspaceId, input);
  reveal({ name: credential.name, token });
  return credential;
}

// --- Form helpers ------------------------------------------------------------

/** Package names from a comma, space or line separated field. Undefined means "no restriction". */
export function parsePackageNames(text: string): string[] | undefined {
  const names = [...new Set(text.split(/[\s,]+/).filter(Boolean))];
  return names.length > 0 ? names : undefined;
}

/** The end of the chosen local day as an ISO 8601 string, or null for no (or an unusable) date. */
export function expiryFromDateInput(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(year, month - 1, day, 23, 59, 59);
  return date.getMonth() === month - 1 ? date.toISOString() : null;
}

/** Tomorrow as a `YYYY-MM-DD` value for the date field's `min`: an expiry must be in the future. */
function tomorrow(): string {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// --- The panel ---------------------------------------------------------------

export function WorkspaceCredentialsPanel({ api, workspaceId }: { api: WorkspaceApi; workspaceId: string }) {
  // Keyed by workspace so a token shown for one workspace is never carried over to another. The screen's
  // test-only props are not passed through: only `api` and `workspaceId` reach it.
  return <CredentialsScreen key={workspaceId} api={api} workspaceId={workspaceId} />;
}

/**
 * The panel itself. `initialSecret` exists so a test can render the state after a credential was created;
 * the public panel never sets it.
 *
 * The one-time dialog is rendered here, outside the loading and error states of the queries behind the
 * list: it holds the only copy of the token, so a refetch that fails must not take it off the screen.
 */
export function CredentialsScreen({
  api,
  workspaceId,
  initialSecret = { status: "hidden" },
}: {
  api: WorkspaceApi;
  workspaceId: string;
  initialSecret?: SecretState;
}) {
  const detailResult = useQuery(workspaceDetailQuery(api, workspaceId));
  const listResult = useQuery({
    ...credentialsQuery(api, workspaceId),
    enabled: can(detailResult.data, "miniapps.credentials.create"),
  });
  const [secret, dispatch] = useReducer(secretReducer, initialSecret);

  const create = useWorkspaceMutation(api, workspaceId, (input: CreateCredentialInput) =>
    createCredentialAndReveal(api, workspaceId, input, (revealed) => dispatch({ type: "created", ...revealed })),
  );
  const revoke = useWorkspaceMutation(api, workspaceId, (credentialId: string) =>
    api.revokeCredential(workspaceId, credentialId),
  );

  return (
    <>
      <Panel title={TITLE} description={DESCRIPTION}>
        <QueryGate result={detailResult}>
          {(detail) =>
            !can(detail, "miniapps.credentials.create") ? (
              <Restricted>Keys are available to developers, admins and owners.</Restricted>
            ) : (
              <QueryGate result={listResult}>
                {(credentials) => (
                  <CredentialsContent
                    credentials={credentials}
                    canCreate={canCreateCredentials(detail)}
                    canManageSettings={canCreateSettingsKeys(detail)}
                    busy={create.isPending || revoke.isPending}
                    createError={create.error}
                    onCreate={(input, onCreated) => create.mutate(input, { onSuccess: onCreated })}
                    onRevoke={async (credentialId) => {
                      create.reset();
                      await revoke.mutateAsync(credentialId);
                    }}
                  />
                )}
              </QueryGate>
            )
          }
        </QueryGate>
      </Panel>
      {secret.status === "shown" ? (
        <KeySecretDialog name={secret.name} token={secret.token} onDone={() => dispatch({ type: "dismissed" })} />
      ) : null}
    </>
  );
}

interface CredentialsContentProps {
  credentials: CredentialView[];
  /** Whether the viewer can create a credential (see `canCreateCredentials`). */
  canCreate: boolean;
  /** Whether the viewer may create a key that also reads and changes miniapp settings (see `canCreateSettingsKeys`). */
  canManageSettings?: boolean;
  busy: boolean;
  /** Why the last Create key failed, shown under the form that sent it. */
  createError?: unknown;
  /** `onCreated` runs when the server accepted the credential, so the form can clear itself. */
  onCreate(input: CreateCredentialInput, onCreated: () => void): void;
  /** Revokes it: rejects with the refusal, which the dialog that asked shows. */
  onRevoke(credentialId: string): Promise<void>;
}

/**
 * The create form and the credential table. Revoke is offered on every credential the viewer can see: the
 * server allows a credential's creator or an admin and says so when it refuses (in the dialog Revoke asks in),
 * and the listing does not say who the viewer is, so a developer revoking their own key must not be hidden
 * from them.
 */
function CredentialsContent({ credentials, canCreate, canManageSettings = false, busy, createError, onCreate, onRevoke }: CredentialsContentProps) {
  const [name, setName] = useState("");
  const [settings, setSettings] = useState(false);
  const [packages, setPackages] = useState("");
  const [expires, setExpires] = useState("");
  const nameId = useId();
  const packagesId = useId();
  const expiresId = useId();
  const ask = useAsking<CredentialView>((credential) => credential.credentialId, busy);
  const asking = ask.asking;
  const t = licenseStrings.confirm;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    const input: CreateCredentialInput = { name: trimmed };
    if (settings) input.scopes = SETTINGS_KEY_SCOPES;
    const packageNames = settings ? undefined : parsePackageNames(packages);
    if (packageNames) input.packageNames = packageNames;
    const expiresAt = expiryFromDateInput(expires);
    if (expiresAt) input.expiresAt = expiresAt;
    onCreate(input, () => {
      setName("");
      setPackages("");
      setExpires("");
      setSettings(false);
    });
  }

  return (
    <>
      {canCreate ? (
        <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
          <div className="grid gap-2">
            <Label htmlFor={nameId}>Name</Label>
            <Input
              id={nameId}
              required
              maxLength={64}
              autoComplete="off"
              placeholder="CI publisher"
              className="w-56"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor={packagesId}>Packages (optional)</Label>
            <Input
              id={packagesId}
              autoComplete="off"
              placeholder="com.example.app, com.example.other"
              className="w-72"
              value={settings ? "" : packages}
              disabled={settings}
              onChange={(event) => setPackages(event.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor={expiresId}>Expires (optional)</Label>
            <Input
              id={expiresId}
              type="date"
              min={tomorrow()}
              className="w-44"
              value={expires}
              onChange={(event) => setExpires(event.target.value)}
            />
          </div>
          {canManageSettings ? (
            <Checkbox
              label="Can read and change miniapp settings (every package)"
              className="h-9"
              checked={settings}
              onChange={(event) => setSettings(event.target.checked)}
            />
          ) : null}
          <Button type="submit" disabled={busy || name.trim() === ""}>
            Create key
          </Button>
          <div className="basis-full empty:hidden">
            <ErrorNotice error={createError} />
          </div>
        </form>
      ) : (
        <Restricted>
          Only members of this workspace with the developer role or above can create keys, because a key acts as the
          member who created it.
        </Restricted>
      )}

      {credentials.length === 0 ? (
        <Restricted>No keys yet.</Restricted>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-muted-foreground text-xs">
              <tr>
                <th className="py-3 pr-4 font-semibold">Key</th>
                <th className="py-3 pr-4 font-semibold">Packages</th>
                <th className="py-3 pr-4 font-semibold">Expires</th>
                <th className="py-3 pr-4 font-semibold">Last used</th>
                <th className="py-3 font-semibold">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {credentials.map((credential) => (
                <tr key={credential.credentialId} className="border-t align-top">
                  <td className="py-3 pr-4">
                    <div className="text-[15px] font-semibold">{credential.name}</div>
                    <code className="text-muted-foreground text-xs">{credential.display}</code>
                    <div className="text-muted-foreground text-xs">
                      {credential.issuedByService
                        ? `Issued by the ${credential.issuedByService} service`
                        : credential.createdByEmail
                          ? `Created by ${credential.createdByEmail}`
                          : null}
                    </div>
                  </td>
                  <td className="py-3 pr-4">
                    {credential.packageNames.length > 0 ? credential.packageNames.join(", ") : "All packages"}
                  </td>
                  <td className="py-3 pr-4">{credential.expiresAt ? formatDate(credential.expiresAt) : "Never"}</td>
                  <td className="py-3 pr-4">
                    {credential.lastUsedAt ? formatDateTime(credential.lastUsedAt) : "Never used"}
                  </td>
                  <td className="py-3 text-right">
                    <Button
                      ref={ask.trigger(credential.credentialId)}
                      type="button"
                      variant="destructive-secondary"
                      size="sm"
                      aria-label={`Revoke ${credential.name}`}
                      disabled={busy}
                      onClick={() => ask.ask(credential, credentials)}
                    >
                      Revoke
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {asking ? (
        <ConfirmDialog
          title={t.revokeKey.title(asking.name)}
          description={t.revokeKey.body}
          cancelLabel={t.cancel}
          confirmLabel={t.revokeKey.action}
          onConfirm={async () => {
            await onRevoke(asking.credentialId);
            return null;
          }}
          onClose={ask.close}
        />
      ) : null}
    </>
  );
}
