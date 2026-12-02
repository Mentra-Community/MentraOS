/**
 * Integrations: how a workspace's people and systems use its miniapps from outside the Mentra App, through the Mentra
 * MCP (design_docs/platform/mentra-mcp/spec.md).
 *
 *  - Everyone: connecting their own AI client to the MCP's URL, one tab per client. The client signs them in to
 *    Mentra and asks which of their miniapps it may use; Connected apps on their Mentra account lists and revokes it.
 *  - Whoever may create keys: workspace keys, for a system or a script. A key uses the workspace's miniapps as the
 *    member who created it, over REST or the MCP: their read tools always (`tools.read`), and their write tools when
 *    it may make changes (`tools.write`). This panel lists only keys that can call tools; publishing keys stay in Keys.
 *
 * The token is shown once, as in Keys (`credentials-panel`): only the one-time dialog ever holds it.
 */

import { useQuery } from "@tanstack/react-query";
import type { CredentialView } from "@mentra/workspace-contract";
import { useId, useReducer, useState, type FormEvent } from "react";
import type { WorkspaceApi } from "../api";
import { formatDate, formatDateTime } from "../lib/format";
import { cn } from "../lib/utils";
import { credentialsQuery, useWorkspaceMutation, workspaceDetailQuery } from "../queries";
import { can, canCreateCredentials } from "../roles";
import { licenseStrings } from "../strings/licenses";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { ErrorNotice, Panel, QueryGate, Restricted } from "./common";
import { ConfirmDialog, useAsking } from "./confirm-dialog";
import { createCredentialAndReveal, expiryFromDateInput, secretReducer, type SecretState } from "./credentials-panel";
import { KeySecretDialog } from "./secret-dialog";

/** A key's scopes: it uses the miniapps' read tools, and their write tools too when it may make changes. */
export const TOOLS_READ_SCOPE = "tools.read";
export const TOOLS_WRITE_SCOPE = "tools.write";

/** Where this Core's MCP and its REST face answer (`/api/portal/me`'s `integrations`). */
export interface IntegrationUrls {
  /** The URL a person adds to their AI client: `https://mcp.mentraglass.com/mcp`. */
  mcpUrl: string;
  /** The REST face's base: `https://mcp.mentraglass.com/api/tools`. */
  toolsUrl: string;
}

/** The keys this panel shows: a workspace's keys that can call tools. */
export function integrationKeys(credentials: CredentialView[]): CredentialView[] {
  return credentials.filter(
    (credential) => credential.scopes.includes(TOOLS_READ_SCOPE) || credential.scopes.includes(TOOLS_WRITE_SCOPE),
  );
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
  const create = useWorkspaceMutation(api, workspaceId, (input: KeyInput) =>
    createCredentialAndReveal(
      api,
      workspaceId,
      {
        name: input.name,
        scopes: input.write ? [TOOLS_READ_SCOPE, TOOLS_WRITE_SCOPE] : [TOOLS_READ_SCOPE],
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      },
      (revealed) => dispatch({ type: "created", ...revealed }),
    ),
  );
  const revoke = useWorkspaceMutation(api, workspaceId, (credentialId: string) => api.revokeCredential(workspaceId, credentialId));

  return (
    <>
      <Panel title="Connect an AI client" description="Use your Mentra miniapps from Claude, ChatGPT or any MCP client.">
        <ClientSteps mcpUrl={urls.mcpUrl} />
      </Panel>
      <Panel
        title="Workspace keys"
        description="Let a system or script use this workspace's miniapps. A key acts as the person who created it."
      >
        <QueryGate result={detailResult}>
          {(detail) =>
            !can(detail, "miniapps.credentials.create") ? (
              <Restricted>Developers, admins and owners can create workspace keys.</Restricted>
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

export const AI_CLIENTS = ["Claude", "ChatGPT", "Other MCP client"] as const;
export type AiClient = (typeof AI_CLIENTS)[number];

/** Each client's steps, with the server URL in them. */
function stepsFor(client: AiClient, mcpUrl: string) {
  switch (client) {
    case "Claude":
      return (
        <ol className="list-decimal space-y-1.5 pl-5">
          <li>In Claude, open Settings, then Connectors, and choose Add custom connector.</li>
          <li>Name it Mentra and paste the server URL. Leave the OAuth fields empty.</li>
          <li>Choose Connect, sign in to Mentra, and pick the miniapps Claude can use.</li>
        </ol>
      );
    case "ChatGPT":
      return (
        <ol className="list-decimal space-y-1.5 pl-5">
          <li>In ChatGPT, open Settings, then Apps &amp; Connectors, then Advanced settings, and turn on Developer mode.</li>
          <li>Choose Create, paste the server URL, and select OAuth.</li>
          <li>Sign in to Mentra and pick the miniapps ChatGPT can use.</li>
        </ol>
      );
    case "Other MCP client":
      return (
        <div className="space-y-2">
          <p>Add a remote MCP server (HTTP) with the server URL. The client signs you in to Mentra with OAuth. In Claude Code:</p>
          <CodeBlock>{`claude mcp add --transport http mentra ${mcpUrl}`}</CodeBlock>
        </div>
      );
  }
}

/** How a person connects their own AI client to the Mentra MCP, one tab per client. */
export function ClientSteps({ mcpUrl, initialClient = "Claude" }: { mcpUrl: string; initialClient?: AiClient }) {
  const [client, setClient] = useState<AiClient>(initialClient);
  const panelId = useId();
  return (
    <div className="space-y-4 text-sm">
      <p>
        Server URL: <Code>{mcpUrl}</Code>
      </p>
      <div role="tablist" aria-label="AI client" className="bg-muted inline-flex rounded-lg p-1">
        {AI_CLIENTS.map((name) => (
          <button
            key={name}
            type="button"
            role="tab"
            aria-selected={client === name}
            aria-controls={panelId}
            className={cn(
              "rounded-md px-3 py-1.5 text-sm font-medium",
              client === name ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => setClient(name)}
          >
            {name}
          </button>
        ))}
      </div>
      <div id={panelId} role="tabpanel">
        {stepsFor(client, mcpUrl)}
      </div>
      <p className="text-muted-foreground">
        Disconnect it any time from Connected apps in your Mentra account. Miniapps this workspace assigns you aren't
        available this way yet: use a workspace key for those.
      </p>
    </div>
  );
}

/** A key to create: its name, whether it may make changes, and when it expires. */
interface KeyInput {
  name: string;
  write: boolean;
  expiresAt?: string;
}

interface KeysContentProps {
  keys: CredentialView[];
  canCreate: boolean;
  toolsUrl: string;
  mcpUrl: string;
  busy: boolean;
  createError?: unknown;
  onCreate(input: KeyInput, onCreated: () => void): void;
  onRevoke(credentialId: string): Promise<void>;
}

function KeysContent({ keys, canCreate, toolsUrl, mcpUrl, busy, createError, onCreate, onRevoke }: KeysContentProps) {
  const [name, setName] = useState("");
  const [expires, setExpires] = useState("");
  const [write, setWrite] = useState(false);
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
    onCreate({ name: trimmed, write, ...(expiresAt ? { expiresAt } : {}) }, () => {
      setName("");
      setExpires("");
      setWrite(false);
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
              placeholder="Reporting system"
              className="w-56"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor={expiresId}>Expires (optional)</Label>
            <Input id={expiresId} type="date" className="w-44" value={expires} onChange={(event) => setExpires(event.target.value)} />
          </div>
          <Checkbox
            label="Can make changes"
            className="h-9"
            checked={write}
            onChange={(event) => setWrite(event.target.checked)}
          />
          <Button type="submit" disabled={busy || name.trim() === ""}>
            Create key
          </Button>
          <div className="basis-full empty:hidden">
            <ErrorNotice error={createError} />
          </div>
        </form>
      ) : (
        <Restricted>Only members with the developer role or above can create keys, because a key acts as its creator.</Restricted>
      )}

      <div className="space-y-2 text-sm">
        <p className="font-semibold">Using a key</p>
        <p>
          Send it as <Code>{"Authorization: Bearer <key>"}</Code>. List the tools it can use, then call one with its arguments as
          a JSON body:
        </p>
        <CodeBlock>{`curl ${toolsUrl} -H "Authorization: Bearer $MENTRA_KEY"

curl -X POST ${toolsUrl}/<miniapp>/<tool> \\
  -H "Authorization: Bearer $MENTRA_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{ ... }'`}</CodeBlock>
        <p>
          A call answers <Code>{"{result}"}</Code> or <Code>{"{error: {code, message}}"}</Code>. MCP clients can use the key
          with <Code>{mcpUrl}</Code> instead of signing in.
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
                <th className="py-3 pr-4 font-semibold">Access</th>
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
                  <td className="py-3 pr-4">{credential.scopes.includes(TOOLS_WRITE_SCOPE) ? "Read and change" : "Read"}</td>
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
