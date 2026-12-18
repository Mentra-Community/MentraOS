/**
 * Integrations: how a workspace's people and systems use its miniapps from outside the Mentra App, through the Mentra
 * MCP (design_docs/platform/mentra-mcp/spec.md).
 *
 *  - Everyone: connecting their own AI client to the MCP's URL, one tab per client, with each client's menus as
 *    design_docs/platform/mentra-mcp/connect.md gives them (change both together). The client signs them in to Mentra,
 *    which asks for Read, and Write if they tick it, over all their miniapps; Connected apps on their Mentra account
 *    lists and revokes it.
 *  - Whoever may create keys (Developers, Admins and Owners): Keys, the one place a workspace key is made, for a
 *    system, a script or an AI client. A key has Read, always, and Write when it is given it, and acts as the member
 *    who created it, never beyond their role now (`keyCapabilities`): Read reaches the workspace's miniapps' read
 *    tools (REST, or the MCP as a bearer) and, for an Admin or Owner, Fleet's reads of the workspace, its miniapps'
 *    settings included; Write adds their write tools and, for an Admin or Owner, Fleet's changes (settings,
 *    assigning, pinning). Every key of the workspace the viewer may see is listed.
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
import type { WorkspaceKeyAccess } from "@mentra/workspace-contract";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import { useId, useReducer, useState, type FormEvent } from "react";
import type { WorkspaceApi } from "../api";
import { cn } from "../lib/utils";
import { PlainLink, type ShellLinkComponent } from "../shell/link";
import { credentialsQuery, toolsQuery, useWorkspaceMutation, workspaceDetailQuery } from "../queries";
import { can, canCreateCredentials } from "../roles";
import { Button, buttonVariants } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Badge, CopyButton, ErrorNotice, Panel, QueryGate, Restricted } from "./common";
import {
  createCredentialAndReveal,
  expiryFromDateInput,
  KeysTable,
  secretReducer,
  tomorrow,
  type SecretState,
} from "./credentials-panel";
import { tileLetter } from "./licenses/product";
import { KeySecretDialog } from "./secret-dialog";

/** Where this Core's MCP and its REST face answer (`/api/portal/me`'s `integrations`). */
export interface IntegrationUrls {
  /** The URL a person adds to their AI client: `https://mcp.mentraglass.com/`. */
  mcpUrl: string;
  /** The REST face's base: `https://mcp.mentraglass.com/api/tools`. */
  toolsUrl: string;
}

/** The Integrations page's parts, one per tab of its header (`HeaderTabs`), in order. */
export type IntegrationsTab = "connect" | "keys" | "tools";
export const INTEGRATIONS_TABS: ReadonlyArray<{ key: IntegrationsTab; label: string }> = [
  { key: "connect", label: "Connect AI client" },
  { key: "keys", label: "Keys" },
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
        access: (input.write ? ["read", "write"] : ["read"]) satisfies WorkspaceKeyAccess[],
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
          title="Keys"
          description="Let a system, a script or an AI client use this workspace as you. A key acts as the person who created it, and never does more than their role allows."
        >
          <QueryGate result={detailResult}>
            {(detail) =>
              !can(detail, "miniapps.credentials.create") ? (
                <Restricted>Developers, admins and owners can create workspace keys.</Restricted>
              ) : (
                <QueryGate result={listResult}>
                  {(credentials) => (
                    <KeysContent
                      keys={credentials}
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
          description="What a workspace key can call, as your role allows: a key you create reaches exactly these. Tools that make changes need a key with Write."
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
        <div className="space-y-3">
          <p className="flex flex-wrap items-center gap-2">
            <a
              href={claudeInstallLink(mcpUrl)}
              target="_blank"
              rel="noopener noreferrer"
              className={buttonVariants({ variant: "default", size: "sm" })}
            >
              Add to Claude
              <ArrowUpRight aria-hidden="true" />
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </p>
          <p>
            This opens Claude&apos;s Add custom connector with the name and server URL filled in. Choose Add, then Connect, and sign in to
            Mentra. If Claude asks for a sign-in method, keep the one it detects and leave the client ID empty.
          </p>
          <p className="text-muted-foreground">
            No Add in Claude? On a Team or Enterprise plan an owner adds connectors. If Mentra is already in your connectors, your
            organization added it: choose it, then Connect. To add it by hand, open Customize, then Connectors (some of it is called
            Plugins now), choose Add, then Add custom connector, and paste the server URL.
          </p>
        </div>
      );
    case "ChatGPT":
      return (
        <div className="space-y-3">
          <p className="flex flex-wrap items-center gap-2">
            <CopyButton text={mcpUrl} label="Copy server URL" ariaLabel="Copy the server URL" />
            <a
              href={CHATGPT_PLUGINS_URL}
              target="_blank"
              rel="noopener noreferrer"
              className={buttonVariants({ variant: "default", size: "sm" })}
            >
              Open ChatGPT Plugins
              <ArrowUpRight aria-hidden="true" />
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </p>
          <p className="text-muted-foreground">
            ChatGPT has no link that fills in its form, so copy the URL first. A Business, Enterprise or Edu workspace is needed.
          </p>
          <ol className="list-decimal space-y-1.5 pl-5">
            <li>In Plugins, choose +, then Add custom MCP server.</li>
            <li>Name it {connectorName(mcpUrl)}, paste the server URL, and choose OAuth.</li>
            <li>Tick I understand and want to continue, then Create as a plugin.</li>
            <li>Install it and sign in to Mentra. In a chat, type @ and pick it.</li>
          </ol>
        </div>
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

/**
 * The connector's name in Claude, as design_docs/platform/mentra-mcp/connect.md gives it: `Mentra` for production, and
 * `Mentra [Staging]` or `Mentra [Dev]` for an `mcp.<env>.mentraglass.com`, so a person with several sees which is which.
 */
export function connectorName(mcpUrl: string): string {
  let host: string;
  try {
    host = new URL(mcpUrl).hostname;
  } catch {
    return "Mentra";
  }
  const env = /^mcp\.([a-z0-9-]+)\.mentraglass\.com$/.exec(host)?.[1];
  return env ? `Mentra [${env.charAt(0).toUpperCase()}${env.slice(1)}]` : "Mentra";
}

/**
 * claude.ai's install link for a custom connector: it opens Add custom connector with the name and URL filled in, and
 * the person confirms there (claude.com/docs/connectors/building/directory-vs-custom, "Custom connector install link").
 */
export function claudeInstallLink(mcpUrl: string): string {
  const params = new URLSearchParams({ modal: "add-custom-connector", connectorName: connectorName(mcpUrl), connectorUrl: mcpUrl });
  return `https://claude.ai/customize/connectors?${params.toString().replace(/\+/g, "%20")}`;
}

/** ChatGPT's Plugins page, where Add custom MCP server is. ChatGPT has no link that fills that form in. */
export const CHATGPT_PLUGINS_URL = "https://chatgpt.com/plugins";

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
        Mentra then asks whether it may only read your miniapps or also change them. It reaches every miniapp you have, including ones
        you add later. Disconnect it any time from Connected apps in your Mentra account.
      </p>
    </div>
  );
}

/** A key to create: its name, whether it has Write (Read it always has), and when it expires. */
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
        <form onSubmit={submit} className="space-y-3">
          <div className="flex flex-wrap items-end gap-3">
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
              <Input
                id={expiresId}
                type="date"
                min={tomorrow()}
                className="w-44"
                value={expires}
                onChange={(event) => setExpires(event.target.value)}
              />
            </div>
          </div>
          <fieldset className="space-y-1">
            <legend className="mb-1 text-sm font-semibold">Permissions</legend>
            <Checkbox label="Read" checked disabled readOnly />
            <p className="text-muted-foreground pb-1 pl-8 text-sm">
              Read tools, and for an admin or owner this workspace's miniapps and their settings, devices and people.
            </p>
            <Checkbox label="Write" checked={write} onChange={(event) => setWrite(event.target.checked)} />
            <p className="text-muted-foreground pl-8 text-sm">
              Tools that make changes, and for an admin or owner changing miniapp settings, installing and pinning miniapps.
            </p>
          </fieldset>
          <Button type="submit" disabled={busy || name.trim() === ""}>
            Create key
          </Button>
          <div className="empty:hidden">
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

      <KeysTable keys={keys} busy={busy} onRevoke={onRevoke} />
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
