/**
 * Integrations: how a workspace's people and systems use its miniapps from outside the Mentra App, through the Mentra
 * MCP (design_docs/platform/mentra-mcp/spec.md).
 *
 *  - Everyone: connecting their own AI client to the MCP's URL, one tab per client. The client signs them in to
 *    Mentra and asks which of their miniapps it may use; Connected apps on their Mentra account lists and revokes it.
 *  - Whoever may create keys: workspace keys, for a system or a script. A key uses the workspace's miniapps as the
 *    member who created it, over REST (or the MCP, sent as a bearer): their read tools always (`tools.read`), and their write tools when
 *    it may make changes (`tools.write`). This panel lists only keys that can call tools; publishing keys stay in Keys.
 *  - Everyone: the tools a key they made would reach, by their role, per miniapp, read from the manifests by Core
 *    (`GET /:workspaceId/tools`, the list `GET /api/tools` gives such a key): what each does, its inputs and answer,
 *    whether it reads or makes changes, and a `curl` with this environment's address. Each miniapp is a section,
 *    closed at first, whose row shows its icon, name and a summary ("2 tools · read only"). Under them, greyed, the
 *    deployment's default miniapps with tools that the workspace doesn't install automatically (`unassigned`): no key
 *    reaches them, so they show their tools' names only and link to the host's Fleet Miniapps page (`miniappsLink`).
 *
 * The token is shown once, as in Keys (`credentials-panel`): only the one-time dialog ever holds it.
 */

import { useQuery } from "@tanstack/react-query";
import type {
  CredentialView,
  UnassignedToolsMiniappView,
  WorkspaceToolsResponse,
  WorkspaceToolView,
} from "@mentra/workspace-contract";
import { ChevronRight } from "lucide-react";
import { useId, useReducer, useState, type FormEvent } from "react";
import type { WorkspaceApi } from "../api";
import { formatDate, formatDateTime } from "../lib/format";
import { cn } from "../lib/utils";
import { PlainLink, type ShellLinkComponent } from "../shell/link";
import { credentialsQuery, toolsQuery, useWorkspaceMutation, workspaceDetailQuery } from "../queries";
import { can, canCreateCredentials } from "../roles";
import { licenseStrings } from "../strings/licenses";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Badge, CopyButton, ErrorNotice, Panel, QueryGate, Restricted } from "./common";
import { ConfirmDialog, useAsking } from "./confirm-dialog";
import { createCredentialAndReveal, expiryFromDateInput, secretReducer, type SecretState } from "./credentials-panel";
import { tileLetter } from "./licenses/product";
import { KeySecretDialog } from "./secret-dialog";

/** A key's scopes: it uses the miniapps' read tools, and their write tools too when it may make changes. */
export const TOOLS_READ_SCOPE = "tools.read";
export const TOOLS_WRITE_SCOPE = "tools.write";

/** Where this Core's MCP and its REST face answer (`/api/portal/me`'s `integrations`). */
export interface IntegrationUrls {
  /** The URL a person adds to their AI client: `https://mcp.mentraglass.com/`. */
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

/** The Integrations page's parts, one per tab of its header (`HeaderTabs`), in order. */
export type IntegrationsTab = "connect" | "keys" | "tools";
export const INTEGRATIONS_TABS: ReadonlyArray<{ key: IntegrationsTab; label: string }> = [
  { key: "connect", label: "Connect AI client" },
  { key: "keys", label: "Workspace keys" },
  { key: "tools", label: "Available tools" },
];

export function WorkspaceIntegrationsPanel(props: {
  api: WorkspaceApi;
  workspaceId: string;
  urls: IntegrationUrls;
  /** The part shown: the host draws the tabs that choose it. */
  tab: IntegrationsTab;
  /** The host's Fleet Miniapps page, where "Install automatically" is: the greyed miniapps link to it. */
  miniappsLink?: MiniappsLink;
}) {
  // Keyed by workspace, as Keys: a token shown for one workspace is never carried over to another.
  return <IntegrationsScreen key={props.workspaceId} {...props} />;
}

/**
 * The panel itself: the part `tab` names. The queries behind every part run whichever is shown, so changing tabs
 * doesn't wait. `initialSecret` exists so a test can render the state after a key was created.
 */
export function IntegrationsScreen({
  api,
  workspaceId,
  urls,
  tab,
  miniappsLink,
  initialSecret = { status: "hidden" },
}: {
  api: WorkspaceApi;
  workspaceId: string;
  urls: IntegrationUrls;
  tab: IntegrationsTab;
  miniappsLink?: MiniappsLink;
  initialSecret?: SecretState;
}) {
  const detailResult = useQuery(workspaceDetailQuery(api, workspaceId));
  const mayCreate = canCreateCredentials(detailResult.data);
  const listResult = useQuery({
    ...credentialsQuery(api, workspaceId),
    enabled: can(detailResult.data, "miniapps.credentials.create"),
  });
  const toolsResult = useQuery(toolsQuery(api, workspaceId));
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
      {tab === "connect" ? (
        <Panel title="Connect an AI client" description="Use your Mentra miniapps from Claude, ChatGPT or any MCP client.">
          <ClientSteps mcpUrl={urls.mcpUrl} />
        </Panel>
      ) : tab === "keys" ? (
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
      ) : (
        <Panel
          title="Tools"
          description="What a workspace key can call, as your role allows: a key you create reaches exactly these. Tools that make changes need a key that can make changes."
        >
          <QueryGate result={toolsResult}>
            {(tools) => <ToolsList tools={tools} toolsUrl={urls.toolsUrl} {...(miniappsLink ? { miniappsLink } : {})} />}
          </QueryGate>
        </Panel>
      )}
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
  busy: boolean;
  createError?: unknown;
  onCreate(input: KeyInput, onCreated: () => void): void;
  onRevoke(credentialId: string): Promise<void>;
}

function KeysContent({ keys, canCreate, toolsUrl, busy, createError, onCreate, onRevoke }: KeysContentProps) {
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
          Send it as <Code>{"Authorization: Bearer <key>"}</Code>. Tools, below, has a ready call for each tool, with its
          arguments as a JSON body. This lists the tools a key can use:
        </p>
        <CodeBlock>{`curl ${toolsUrl} -H "Authorization: Bearer $MENTRA_KEY"`}</CodeBlock>
        <p>
          A call answers <Code>{"{result}"}</Code> or <Code>{"{error: {code, message}}"}</Code>.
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

/** One property of a JSON Schema object, as the manifests declare them. */
interface SchemaProperty {
  type?: string;
  description?: string;
  enum?: unknown[];
  items?: { type?: string };
}

/** The properties of an object schema, each with whether it is required; none for anything else. */
function schemaFields(schema: Record<string, unknown> | undefined): Array<{ name: string; required: boolean; property: SchemaProperty }> {
  const properties = schema?.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return [];
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(properties as Record<string, SchemaProperty>).map(([name, property]) => ({
    name,
    required: required.includes(name),
    property: property && typeof property === "object" ? property : {},
  }));
}

function typeLabel(property: SchemaProperty): string {
  if (property.enum?.length) return property.enum.map((value) => JSON.stringify(value)).join(" | ");
  if (property.type === "array") return `${property.items?.type ?? "any"}[]`;
  return property.type ?? "any";
}

/** A value to show in a ready call: the first allowed one, else a placeholder of the property's type. */
function exampleValue(name: string, property: SchemaProperty): unknown {
  if (property.enum?.length) return property.enum[0];
  switch (property.type) {
    case "number":
    case "integer":
      return 0;
    case "boolean":
      return false;
    case "array":
      return [];
    default:
      return `<${name}>`;
  }
}

/** A ready `curl` for a tool: this environment's address, the key from `$MENTRA_KEY`, and its required arguments. */
export function curlFor(tool: WorkspaceToolView, toolsUrl: string): string {
  const url = new URL(tool.path, toolsUrl).href;
  const required = schemaFields(tool.inputSchema).filter((field) => field.required);
  const lines = [`curl -X POST ${url}`, `  -H "Authorization: Bearer $MENTRA_KEY"`];
  if (required.length > 0) {
    const body = JSON.stringify(Object.fromEntries(required.map((field) => [field.name, exampleValue(field.name, field.property)])));
    lines.push(`  -H "Content-Type: application/json"`, `  -d '${body.replaceAll("'", "'\\''")}'`);
  }
  return lines.join(" \\\n");
}

/** A schema's fields at a glance, or `empty` when it has none. */
function Fields({ schema, empty }: { schema: Record<string, unknown> | undefined; empty: string }) {
  const fields = schemaFields(schema);
  if (fields.length === 0) return <span className="text-muted-foreground">{empty}</span>;
  return (
    <ul className="space-y-1">
      {fields.map(({ name, required, property }) => (
        <li key={name}>
          <code className="font-mono text-[13px] font-semibold">{name}</code>{" "}
          <span className="text-muted-foreground font-mono text-xs">
            {typeLabel(property)}
            {required ? ", required" : ""}
          </span>
          {property.description ? <span className="text-muted-foreground"> — {property.description}</span> : null}
        </li>
      ))}
    </ul>
  );
}

/** Where "Miniapps" goes: the host's Fleet Miniapps page, through its own link, when it has one. */
export interface MiniappsLink {
  href: string;
  linkComponent?: ShellLinkComponent;
}

/** The colors of a miniapp with no icon, as Fleet's tiles (`portal/fleet`'s `MiniappIcon`). */
const TILE_COLORS = ["#14614a", "#7c4a1e", "#2a4f8f", "#6b3d7a", "#3d4a5c", "#8a3b3b", "#2f6b6b", "#5b5b1f"];

function tileColor(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return TILE_COLORS[hash % TILE_COLORS.length]!;
}

/** Only a web address is drawn as an image; anything else gets the letter tile. */
function iconSource(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const { protocol } = new URL(url);
    return protocol === "https:" || protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * A miniapp's icon as Fleet's Miniapps page draws it: a rounded square, the registry's image, or a tile with the first
 * letter of its name in a color of its own when there is none or it does not load. Decorative: the name is beside it.
 */
export function MiniappIcon({ id, name, iconUrl, size = 32 }: { id: string; name: string; iconUrl?: string | null; size?: number }) {
  const src = iconSource(iconUrl);
  const [failed, setFailed] = useState<string | null>(null);
  const box = { width: size, height: size, borderRadius: "23%" };
  if (src !== null && failed !== src) {
    return (
      <span aria-hidden="true" className="bg-hover inline-flex shrink-0 overflow-hidden" style={box}>
        <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" className="block size-full object-cover" onError={() => setFailed(src)} />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      data-letter-tile=""
      className="inline-flex shrink-0 items-center justify-center font-semibold text-white"
      style={{ ...box, background: tileColor(id), fontSize: Math.round(size * 0.5) }}
    >
      {tileLetter(name)}
    </span>
  );
}

/** "2 tools · read only", "3 tools · 1 makes changes". */
export function toolsSummary(tools: ReadonlyArray<Pick<WorkspaceToolView, "access">>): string {
  const count = `${tools.length} ${tools.length === 1 ? "tool" : "tools"}`;
  const writes = tools.filter((tool) => tool.access === "write").length;
  if (writes === 0) return `${count} · read only`;
  return `${count} · ${writes} ${writes === 1 ? "makes" : "make"} changes`;
}

/**
 * The tools, per miniapp, as Core lists them: each miniapp the workspace assigns is a section, closed at first, whose
 * row has its icon, name and a summary and which opens to its tools. Under them, greyed, the miniapps with tools that the
 * workspace doesn't install automatically: no key reaches those, so they list their tools' names only and say how to
 * turn them on.
 */
export function ToolsList({
  tools,
  toolsUrl,
  miniappsLink,
}: {
  tools: Required<WorkspaceToolsResponse>;
  toolsUrl: string;
  miniappsLink?: MiniappsLink;
}) {
  const { items, unassigned } = tools;
  if (items.length === 0 && unassigned.length === 0) {
    return <Restricted>No tools yet. None of the miniapps this workspace installs automatically offers tools.</Restricted>;
  }
  const byMiniapp = new Map<string, WorkspaceToolView[]>();
  for (const tool of items) byMiniapp.set(tool.miniapp, [...(byMiniapp.get(tool.miniapp) ?? []), tool]);
  return (
    <div className="space-y-6">
      {items.length === 0 ? (
        <Restricted>None of the miniapps this workspace installs automatically offers tools.</Restricted>
      ) : (
        <div className="divide-y rounded-lg border">
          {[...byMiniapp.values()].map((list) => (
            <MiniappTools key={list[0]!.miniapp} tools={list} toolsUrl={toolsUrl} />
          ))}
        </div>
      )}
      {unassigned.length > 0 ? <UnassignedMiniapps miniapps={unassigned} miniappsLink={miniappsLink} /> : null}
    </div>
  );
}

/** One assigned miniapp: its row, closed at first, opening to its tools. */
function MiniappTools({ tools, toolsUrl }: { tools: WorkspaceToolView[]; toolsUrl: string }) {
  const first = tools[0]!;
  return (
    <details className="group/miniapp" data-miniapp={first.miniapp}>
      <summary className="hover:bg-hover flex cursor-pointer list-none items-center gap-3 px-4 py-3 select-none [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden="true" className="text-muted-foreground size-4 shrink-0 transition-transform group-open/miniapp:rotate-90" />
        <MiniappIcon id={first.miniapp} name={first.miniappName} iconUrl={first.miniappIconUrl} />
        <span className="min-w-0 truncate text-[15px] font-semibold">{first.miniappName}</span>
        <span className="text-muted-foreground ml-auto shrink-0 text-sm">{toolsSummary(tools)}</span>
      </summary>
      <ul className="divide-y border-t px-4">
        {tools.map((tool) => (
          <ToolItem key={tool.name} tool={tool} toolsUrl={toolsUrl} />
        ))}
      </ul>
    </details>
  );
}

/** The miniapps with tools that the workspace doesn't install automatically, greyed: names only, and how to turn them on. */
function UnassignedMiniapps({ miniapps, miniappsLink }: { miniapps: UnassignedToolsMiniappView[]; miniappsLink?: MiniappsLink }) {
  const Link = miniappsLink?.linkComponent ?? PlainLink;
  return (
    <section aria-label="Miniapps not installed automatically" className="space-y-2">
      <p className="text-muted-foreground text-sm">
        Turn on Install automatically in{" "}
        {miniappsLink ? (
          <Link href={miniappsLink.href} className="text-foreground font-semibold underline underline-offset-4">
            Miniapps
          </Link>
        ) : (
          "Miniapps"
        )}{" "}
        to use these with a key.
      </p>
      <ul className="divide-y rounded-lg border">
        {miniapps.map((miniapp) => (
          <li key={miniapp.packageName} data-unassigned={miniapp.miniapp} aria-disabled="true" className="flex items-start gap-3 px-4 py-3">
            <span className="opacity-50 grayscale">
              <MiniappIcon id={miniapp.miniapp} name={miniapp.miniappName} iconUrl={miniapp.miniappIconUrl} />
            </span>
            <div className="text-muted-foreground min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-baseline gap-x-3">
                <span className="text-[15px] font-semibold">{miniapp.miniappName}</span>
                <span className="text-sm">Not installed automatically</span>
                <span className="ml-auto text-sm">{toolsSummary(miniapp.tools)}</span>
              </div>
              <p className="font-mono text-xs break-words">{miniapp.tools.map((tool) => tool.tool).join(", ")}</p>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ToolItem({ tool, toolsUrl }: { tool: WorkspaceToolView; toolsUrl: string }) {
  const curl = curlFor(tool, toolsUrl);
  return (
    <li className="space-y-2 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <code className="font-mono text-sm font-semibold">{tool.tool}</code>
        <Badge tone={tool.access === "write" ? "outline" : "neutral"}>{tool.access === "write" ? "Makes changes" : "Reads"}</Badge>
      </div>
      <p>{tool.description}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">Inputs</dt>
        <dd>
          <Fields schema={tool.inputSchema} empty="None" />
        </dd>
        <dt className="text-muted-foreground">Answer</dt>
        <dd>
          <Fields schema={tool.outputSchema} empty={tool.outputSchema ? "A JSON object" : "Not described"} />
        </dd>
      </dl>
      <details className="group">
        <summary className="text-muted-foreground hover:text-foreground w-fit cursor-pointer list-none text-xs font-semibold select-none [&::-webkit-details-marker]:hidden">
          <span className="group-open:hidden">Show call</span>
          <span className="hidden group-open:inline">Hide call</span>
        </summary>
        <div className="space-y-2 pt-2">
          <CodeBlock>{curl}</CodeBlock>
          <CopyButton text={curl} ariaLabel={`Copy the call to ${tool.tool}`} />
        </div>
      </details>
    </li>
  );
}
