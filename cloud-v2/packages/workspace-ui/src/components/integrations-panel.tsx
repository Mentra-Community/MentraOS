/**
 * Integrations: how a workspace's people and systems reach its miniapps' data from outside the Mentra App, through the
 * Mentra MCP (design_docs/platform/mentra-mcp/spec.md).
 *
 *  - Everyone: their own AI client (Claude, ChatGPT, Copilot) with the MCP's URL. They sign in to Mentra there and
 *    pick which of their miniapps it may read; Connected apps on their Mentra account lists and revokes it.
 *  - Whoever may create keys: workspace keys with `tools.read`, for an IT system, a script, or an AI client that can't
 *    sign a person in. Such a key reads the workspace's assigned miniapps' tools, as the member who created it, over
 *    the MCP or over REST (`<toolsUrl>/<miniapp>/<tool>`). This panel creates only `tools.read` keys and lists only
 *    those; publishing keys stay in Keys.
 *
 * The token is shown once, as in Keys (`credentials-panel`): only the one-time dialog ever holds it.
 */

import { useQuery } from "@tanstack/react-query";
import type { CredentialView } from "@mentra/workspace-contract";
import { useId, useReducer, useState, type FormEvent } from "react";
import type { WorkspaceApi } from "../api";
import { formatDate, formatDateTime } from "../lib/format";
import { credentialsQuery, useWorkspaceMutation, workspaceDetailQuery } from "../queries";
import { can, canCreateCredentials } from "../roles";
import { licenseStrings } from "../strings/licenses";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { ErrorNotice, Panel, QueryGate, Restricted } from "./common";
import { ConfirmDialog, useAsking } from "./confirm-dialog";
import { createCredentialAndReveal, expiryFromDateInput, secretReducer, type SecretState } from "./credentials-panel";
import { KeySecretDialog } from "./secret-dialog";

/** The scope an integration key is created with: read the workspace's miniapps' data through their tools. */
export const TOOLS_READ_SCOPE = "tools.read";

/** Where this Core's MCP and its REST face answer (`/api/portal/me`'s `integrations`). */
export interface IntegrationUrls {
  /** The URL a person adds to their AI client: `https://mcp.mentraglass.com/mcp`. */
  mcpUrl: string;
  /** The REST face's base: `https://mcp.mentraglass.com/api/tools`. */
  toolsUrl: string;
}

/** The keys this panel shows: a workspace's keys that can call tools. */
export function integrationKeys(credentials: CredentialView[]): CredentialView[] {
  return credentials.filter((credential) => credential.scopes.includes(TOOLS_READ_SCOPE));
}

export function WorkspaceIntegrationsPanel(props: { api: WorkspaceApi; workspaceId: string; urls: IntegrationUrls }) {
  // Keyed by workspace, as Keys: a token shown for one workspace is never carried over to another.
  return <IntegrationsScreen key={props.workspaceId} {...props} />;
}

/** The panel itself. `initialSecret` exists so a test can render the state after a key was created. */
export function IntegrationsScreen({
  api,
  workspaceId,
  urls,
  initialSecret = { status: "hidden" },
}: {
  api: WorkspaceApi;
  workspaceId: string;
  urls: IntegrationUrls;
  initialSecret?: SecretState;
}) {
  const detailResult = useQuery(workspaceDetailQuery(api, workspaceId));
  const mayCreate = canCreateCredentials(detailResult.data);
  const listResult = useQuery({
    ...credentialsQuery(api, workspaceId),
    enabled: can(detailResult.data, "miniapps.credentials.create"),
  });
  const [secret, dispatch] = useReducer(secretReducer, initialSecret);
  const create = useWorkspaceMutation(api, workspaceId, (input: { name: string; expiresAt?: string }) =>
    createCredentialAndReveal(api, workspaceId, { ...input, scopes: [TOOLS_READ_SCOPE] }, (revealed) =>
      dispatch({ type: "created", ...revealed }),
    ),
  );
  const revoke = useWorkspaceMutation(api, workspaceId, (credentialId: string) => api.revokeCredential(workspaceId, credentialId));

  return (
    <>
      <Panel
        title="Your AI client"
        description="Use your Mentra miniapps' data, such as your notes, in Claude, ChatGPT or Copilot."
      >
        <PersonalSteps mcpUrl={urls.mcpUrl} />
      </Panel>
      <Panel
        title="Workspace keys"
        description="For an IT system, a script, or an AI client that can't sign you in: a key reads this workspace's miniapps' data, as the member who created it."
      >
        <QueryGate result={detailResult}>
          {(detail) =>
            !can(detail, "miniapps.credentials.create") ? (
              <Restricted>Workspace keys are available to developers, admins and owners.</Restricted>
            ) : (
              <QueryGate result={listResult}>
                {(credentials) => (
                  <KeysContent
                    keys={integrationKeys(credentials)}
                    canCreate={mayCreate}
                    toolsUrl={urls.toolsUrl}
                    mcpUrl={urls.mcpUrl}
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

function Code({ children }: { children: string }) {
  return <code className="bg-muted rounded px-1.5 py-0.5 text-[13px] break-all">{children}</code>;
}

function CodeBlock({ children }: { children: string }) {
  return <pre className="bg-muted overflow-x-auto rounded-md p-3 text-[13px] leading-relaxed whitespace-pre">{children}</pre>;
}

/** How a person adds the Mentra MCP to their own AI client. */
function PersonalSteps({ mcpUrl }: { mcpUrl: string }) {
  return (
    <div className="space-y-3 text-sm">
      <p>
        Add this URL to your AI client as a custom connector (an MCP server): <Code>{mcpUrl}</Code>
      </p>
      <ul className="list-disc space-y-1 pl-5">
        <li>Claude: Settings, Connectors, Add custom connector. Leave the OAuth fields empty.</li>
        <li>ChatGPT: Settings, Apps &amp; Connectors, Advanced settings: turn on Developer mode, then Create with the URL and OAuth.</li>
        <li>Claude Code, Cursor, Copilot and other MCP clients: add a remote (HTTP) MCP server with the URL.</li>
      </ul>
      <p>
        It sends you to sign in to Mentra, then asks which of your miniapps it may read. You can disconnect it at any time
        under Connected apps on your Mentra account.
      </p>
      <p className="text-muted-foreground">
        Miniapps this workspace gives you aren't offered to a personal AI client yet. To reach their data, use a workspace
        key.
      </p>
    </div>
  );
}

interface KeysContentProps {
  keys: CredentialView[];
  canCreate: boolean;
  toolsUrl: string;
  mcpUrl: string;
  busy: boolean;
  createError?: unknown;
  onCreate(input: { name: string; expiresAt?: string }, onCreated: () => void): void;
  onRevoke(credentialId: string): Promise<void>;
}

function KeysContent({ keys, canCreate, toolsUrl, mcpUrl, busy, createError, onCreate, onRevoke }: KeysContentProps) {
  const [name, setName] = useState("");
  const [expires, setExpires] = useState("");
  const nameId = useId();
  const expiresId = useId();
  const ask = useAsking<CredentialView>((credential) => credential.credentialId, busy);
  const asking = ask.asking;
  const t = licenseStrings.confirm;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    const expiresAt = expiryFromDateInput(expires);
    onCreate({ name: trimmed, ...(expiresAt ? { expiresAt } : {}) }, () => {
      setName("");
      setExpires("");
    });
  }

  return (
    <div className="space-y-5">
      {canCreate ? (
        <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
          <div className="grid gap-2">
            <Label htmlFor={nameId}>Name</Label>
            <Input
              id={nameId}
              required
              maxLength={64}
              autoComplete="off"
              placeholder="Reports export"
              className="w-56"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor={expiresId}>Expires (optional)</Label>
            <Input id={expiresId} type="date" className="w-44" value={expires} onChange={(event) => setExpires(event.target.value)} />
          </div>
          <Button type="submit" disabled={busy || name.trim() === ""}>
            Create key
          </Button>
          <div className="basis-full empty:hidden">
            <ErrorNotice error={createError} />
          </div>
        </form>
      ) : (
        <Restricted>
          Only members of this workspace with the developer role or above can create keys, because a key acts as the member
          who created it.
        </Restricted>
      )}

      <div className="space-y-2 text-sm">
        <p>
          <span className="font-semibold">REST.</span> <Code>{`GET ${toolsUrl}`}</Code> lists the key's tools. Each is{" "}
          <Code>{`POST ${toolsUrl}/<miniapp>/<tool>`}</Code> with its arguments as JSON, and answers <Code>{"{result}"}</Code>{" "}
          or <Code>{"{error: {code, message}}"}</Code>:
        </p>
        <CodeBlock>{`curl -X POST ${toolsUrl}/documentation/export_reports \\
  -H "Authorization: Bearer $MENTRA_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"format": "csv", "since": "2026-01-01"}'`}</CodeBlock>
        <p>
          <span className="font-semibold">MCP.</span> An AI client or agent that takes a header can use <Code>{mcpUrl}</Code> with{" "}
          <Code>{"Authorization: Bearer <key>"}</Code> instead of signing in.
        </p>
      </div>

      {keys.length === 0 ? (
        <Restricted>No workspace keys yet.</Restricted>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-muted-foreground text-xs">
              <tr>
                <th className="py-3 pr-4 font-semibold">Key</th>
                <th className="py-3 pr-4 font-semibold">Expires</th>
                <th className="py-3 pr-4 font-semibold">Last used</th>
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
                    <div className="text-muted-foreground text-xs">
                      {credential.createdByEmail ? `Created by ${credential.createdByEmail}` : null}
                    </div>
                  </td>
                  <td className="py-3 pr-4">{credential.expiresAt ? formatDate(credential.expiresAt) : "Never"}</td>
                  <td className="py-3 pr-4">{credential.lastUsedAt ? formatDateTime(credential.lastUsedAt) : "Never used"}</td>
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
    </div>
  );
}
