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
          onDecision={(decision, write) => {
            setBusy(true);
            void decideConsent(deps.current, state.interactionId, decision, write).then((next) => {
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
  onDecision: (decision: ConsentDecision, write?: boolean) => void;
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
 * An AI client asks to use the person's miniapps through the Mentra MCP, as the person: every miniapp the Mentra MCP
 * lists them, now and later, as a workspace key works. Read is always allowed; Write, which lets it change things, is
 * the person's choice and starts unticked. Its name is its own, so the host it sends the person back to stands beside
 * it. The sign-in scopes it may also ask for (its name and email) aren't listed: Read and Write are what the person is
 * deciding on.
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
  onDecision: (decision: ConsentDecision, write?: boolean) => void;
}) {
  const [write, setWrite] = useState(false);
  const named = aiClient.host ? `${consent.clientName} (${aiClient.host})` : consent.clientName;
  return (
    <Page title={`Let ${named} use your Mentra miniapps?`}>
      <p>
        {consent.clientName} will be able to use your miniapps as you, including ones you install or your workspace gives
        you later.
      </p>
      <ul className="access-choices">
        <li>
          <label>
            <input type="checkbox" checked disabled />
            <span>Read: see what your miniapps hold</span>
          </label>
        </li>
        <li>
          <label>
            <input type="checkbox" checked={write} disabled={busy} onChange={() => setWrite((current) => !current)} />
            <span>Write: change things in your miniapps</span>
          </label>
        </li>
      </ul>
      <div className="actions">
        <button className="button button-secondary" type="button" disabled={busy} onClick={() => onDecision("deny")}>
          Deny
        </button>
        <button className="button button-primary" type="button" disabled={busy} onClick={() => onDecision("allow", write)}>
          Allow
        </button>
      </div>
      <p className="muted">You can revoke it at any time under Connected apps.</p>
    </Page>
  );
}
