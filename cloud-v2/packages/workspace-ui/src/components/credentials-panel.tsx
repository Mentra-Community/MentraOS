/**
 * Workspace keys (`msk_`): the shared parts of the one place keys are made, Integrations → Keys
 * (`integrations-panel`), and the list Organization Admins see on Admin tools, which lists and revokes them only.
 *
 * A key has Read, always, and Write when it was given it. It acts as the person who created it, and never does more
 * than their role allows now (`keyCapabilities` in the workspace contract).
 *
 * The token exists exactly once, in the response to its creation. It goes straight into the creating panel's
 * `secret` state, is shown in a dialog that only the Done button closes, and is gone when it does: it is never in
 * the query cache or the mutation cache, never in a URL, and a listing shows only each key's `display`
 * (`msk_prod_…abcd`).
 */

import { useQuery } from "@tanstack/react-query";
import type { CredentialView } from "@mentra/workspace-contract";
import type { CreateCredentialInput, WorkspaceApi } from "../api";
import { formatDate, formatDateTime } from "../lib/format";
import { credentialsQuery, useWorkspaceMutation, workspaceDetailQuery } from "../queries";
import { can } from "../roles";
import { licenseStrings } from "../strings/licenses";
import { Button } from "../ui/button";
import { Panel, QueryGate, Restricted } from "./common";
import { ConfirmDialog, useAsking } from "./confirm-dialog";

const TITLE = "Keys";
const DESCRIPTION =
  "This workspace's keys. A key acts as the person who created it, as far as their role allows. Its members create keys in Integrations.";

/** "Read/Write" for a key that was given Write, else "Read". */
export function keyAccessLabel(credential: Pick<CredentialView, "scopes">): string {
  return credential.scopes.includes("write") ? "Read/Write" : "Read";
}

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

/** The end of the chosen local day as an ISO 8601 string, or null for no (or an unusable) date. */
export function expiryFromDateInput(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(year, month - 1, day, 23, 59, 59);
  return date.getMonth() === month - 1 ? date.toISOString() : null;
}

/** Tomorrow as a `YYYY-MM-DD` value for the date field's `min`: an expiry must be in the future. */
export function tomorrow(): string {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// --- The keys table ------------------------------------------------------------

/**
 * A workspace's keys: name, Read or Read/Write, who created it and when, when it was last used and when it expires,
 * and Revoke. Revoke is offered on every key the viewer can see: the server allows a key's creator or an admin and
 * says so when it refuses (in the dialog Revoke asks in), and the listing does not say who the viewer is, so a
 * developer revoking their own key must not be hidden from them.
 */
export function KeysTable({
  keys,
  busy,
  onRevoke,
}: {
  keys: CredentialView[];
  busy: boolean;
  /** Revokes it: rejects with the refusal, which the dialog that asked shows. */
  onRevoke(credentialId: string): Promise<void>;
}) {
  const ask = useAsking<CredentialView>((credential) => credential.credentialId, busy);
  const asking = ask.asking;
  const t = licenseStrings.confirm;
  if (keys.length === 0) return <Restricted>No keys yet.</Restricted>;
  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="text-muted-foreground text-xs">
            <tr>
              <th className="py-3 pr-4 font-semibold">Key</th>
              <th className="py-3 pr-4 font-semibold">Access</th>
              <th className="py-3 pr-4 font-semibold">Created by</th>
              <th className="py-3 pr-4 font-semibold">Created</th>
              <th className="py-3 pr-4 font-semibold">Last used</th>
              <th className="py-3 pr-4 font-semibold">Expires</th>
              <th className="py-3 font-semibold">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {keys.map((credential) => (
              <tr key={credential.credentialId} className="border-t align-top">
                <td className="py-3 pr-4">
                  <div className="text-[15px] font-semibold">{credential.name}</div>
                  <code className="text-muted-foreground text-xs">{credential.display}</code>
                </td>
                <td className="py-3 pr-4">{keyAccessLabel(credential)}</td>
                <td className="py-3 pr-4 break-all">{credential.createdByEmail ?? "Unknown"}</td>
                <td className="py-3 pr-4">{formatDate(credential.createdAt)}</td>
                <td className="py-3 pr-4">{credential.lastUsedAt ? formatDateTime(credential.lastUsedAt) : "Never used"}</td>
                <td className="py-3 pr-4">{credential.expiresAt ? formatDate(credential.expiresAt) : "Never"}</td>
                <td className="py-3 text-right">
                  <Button
                    ref={ask.trigger(credential.credentialId)}
                    type="button"
                    variant="destructive-secondary"
                    size="sm"
                    aria-label={`Revoke ${credential.name}`}
                    disabled={busy}
                    onClick={() => ask.ask(credential, keys)}
                  >
                    Revoke
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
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

// --- Admin tools' list -----------------------------------------------------------

/** Admin tools → Keys: every key of the workspace, to see and revoke. Keys are created in Integrations → Keys. */
export function WorkspaceCredentialsPanel({ api, workspaceId }: { api: WorkspaceApi; workspaceId: string }) {
  return <CredentialsScreen key={workspaceId} api={api} workspaceId={workspaceId} />;
}

export function CredentialsScreen({ api, workspaceId }: { api: WorkspaceApi; workspaceId: string }) {
  const detailResult = useQuery(workspaceDetailQuery(api, workspaceId));
  const listResult = useQuery({
    ...credentialsQuery(api, workspaceId),
    enabled: can(detailResult.data, "miniapps.credentials.create"),
  });
  const revoke = useWorkspaceMutation(api, workspaceId, (credentialId: string) => api.revokeCredential(workspaceId, credentialId));

  return (
    <Panel title={TITLE} description={DESCRIPTION}>
      <QueryGate result={detailResult}>
        {(detail) =>
          !can(detail, "miniapps.credentials.create") ? (
            <Restricted>Keys are available to developers, admins and owners.</Restricted>
          ) : (
            <QueryGate result={listResult}>
              {(credentials) => (
                <KeysTable
                  keys={credentials}
                  busy={revoke.isPending}
                  onRevoke={async (credentialId) => {
                    await revoke.mutateAsync(credentialId);
                  }}
                />
              )}
            </QueryGate>
          )
        }
      </QueryGate>
    </Panel>
  );
}
