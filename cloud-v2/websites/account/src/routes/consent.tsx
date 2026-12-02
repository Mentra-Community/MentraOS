import { useEffect, useRef, useState } from "react";
import {
  decideConsent,
  initialConsentState,
  startConsent,
  type ConsentDecision,
  type ConsentDeps,
  type ConsentDetails,
  type ConsentState,
} from "../lib/consent-flow";
import type { InteractionApi } from "../lib/interaction-api";
import { MESSAGES } from "../lib/messages";
import { describeScopes } from "../lib/scopes";
import { Loading, Notice, Page } from "../ui";

export interface ConsentRouteProps {
  api: InteractionApi;
  navigate: (url: string) => void;
  search: string;
}

/** `/consent?interaction=…`: a third-party client asks to use the person's Mentra account. */
export function ConsentRoute({ api, navigate, search }: ConsentRouteProps) {
  const [state, setState] = useState<ConsentState>(() => initialConsentState(search));
  const [busy, setBusy] = useState(false);
  const deps = useRef<ConsentDeps>({ api, navigate });
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void startConsent(deps.current, search).then(setState);
  }, [search]);

  switch (state.kind) {
    case "loading":
      return <Loading label="Loading…" />;
    case "redirecting":
      return <Loading label="Continuing…" />;
    case "invalid":
      return (
        <Page title="Sign-in link not valid">
          <Notice tone="error">{MESSAGES.invalidLink}</Notice>
        </Page>
      );
    case "expired":
      return (
        <Page title="Sign-in expired">
          <Notice tone="error">{MESSAGES.signInExpired}</Notice>
        </Page>
      );
    case "error":
      return (
        <Page title="Sign-in did not finish">
          <Notice tone="error">{MESSAGES.authorizeFailed}</Notice>
        </Page>
      );
    case "consent":
      return (
        <ConsentView
          consent={state.consent}
          busy={busy}
          onDecision={(decision, packages) => {
            setBusy(true);
            void decideConsent(deps.current, state.interactionId, decision, packages).then((next) => {
              setState(next);
              setBusy(false);
            });
          }}
        />
      );
  }
}

export function ConsentView({
  consent,
  busy,
  onDecision,
}: {
  consent: ConsentDetails;
  busy: boolean;
  onDecision: (decision: ConsentDecision, packages?: string[]) => void;
}) {
  if (consent.aiClient) return <AiClientConsentView consent={consent} aiClient={consent.aiClient} busy={busy} onDecision={onDecision} />;
  return (
    <Page title={`Allow ${consent.clientName} to use your Mentra account?`}>
      {consent.scopes.length > 0 ? (
        <>
          <p>{consent.clientName} will be able to:</p>
          <ul className="scopes">
            {describeScopes(consent.scopes).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </>
      ) : null}
      <div className="actions">
        <button className="button button-secondary" type="button" disabled={busy} onClick={() => onDecision("deny")}>
          Deny
        </button>
        <button className="button button-primary" type="button" disabled={busy} onClick={() => onDecision("allow")}>
          Allow
        </button>
      </div>
    </Page>
  );
}

/**
 * An AI client asks to use the person's miniapps through the Mentra MCP: the tools each miniapp offers AI clients,
 * as the person. Its name is its own, so the host it sends the person back to stands beside it. Every miniapp starts
 * ticked, with its icon; Allow needs at least one.
 */
export function AiClientConsentView({
  consent,
  aiClient,
  busy,
  onDecision,
}: {
  consent: ConsentDetails;
  aiClient: NonNullable<ConsentDetails["aiClient"]>;
  busy: boolean;
  onDecision: (decision: ConsentDecision, packages?: string[]) => void;
}) {
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(aiClient.miniapps.map((miniapp) => miniapp.packageName)));
  const toggle = (packageName: string) =>
    setChosen((current) => {
      const next = new Set(current);
      if (next.has(packageName)) next.delete(packageName);
      else next.add(packageName);
      return next;
    });
  const named = aiClient.host ? `${consent.clientName} (${aiClient.host})` : consent.clientName;
  return (
    <Page title={`Allow ${named} to use your Mentra miniapps?`}>
      {aiClient.miniapps.length === 0 ? (
        <Notice>None of your miniapps can be used by AI clients yet. Install one in the Mentra App, then connect again.</Notice>
      ) : (
        <>
          <p>
            {consent.clientName} will be able to use the miniapps you tick, as you. It can&apos;t reach miniapps you install
            later until you connect it again.
          </p>
          {consent.scopes.length > 0 ? (
            <>
              <p>It will also be able to:</p>
              <ul className="scopes">
                {describeScopes(consent.scopes).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </>
          ) : null}
          <ul className="miniapp-choices">
            {aiClient.miniapps.map((miniapp) => (
              <li key={miniapp.packageName}>
                <label>
                  <input
                    type="checkbox"
                    checked={chosen.has(miniapp.packageName)}
                    disabled={busy}
                    onChange={() => toggle(miniapp.packageName)}
                  />
                  {miniapp.iconUrl ? (
                    <img className="miniapp-icon" src={miniapp.iconUrl} alt="" width={28} height={28} />
                  ) : (
                    <span className="miniapp-icon" aria-hidden="true" />
                  )}
                  <span>{miniapp.name}</span>
                </label>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="actions">
        <button className="button button-secondary" type="button" disabled={busy} onClick={() => onDecision("deny")}>
          Deny
        </button>
        <button
          className="button button-primary"
          type="button"
          disabled={busy || chosen.size === 0}
          onClick={() => onDecision("allow", aiClient.miniapps.map((miniapp) => miniapp.packageName).filter((name) => chosen.has(name)))}
        >
          Allow
        </button>
      </div>
      <p className="muted">You can revoke it at any time under Connected apps.</p>
    </Page>
  );
}
