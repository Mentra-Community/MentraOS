import { useCallback, useEffect, useRef, useState } from "react";
import type { InteractionApi } from "../lib/interaction-api";
import { continueAfterSignIn, initialLoginState, startLogin, type LoginDeps, type LoginState } from "../lib/login-flow";
import { MESSAGES } from "../lib/messages";
import type { AccountAuthClient } from "../lib/supabase";
import { Loading, Notice, Page } from "../ui";
import { CompanySignInView, type CompanySignInViewProps } from "./company-sign-in";
import { SignInView } from "./sign-in";

export interface LoginRouteProps {
  auth: AccountAuthClient;
  api: InteractionApi;
  navigate: (url: string) => void;
  origin: string;
  search: string;
}

/** `/login?interaction=…`, the login step of Core's sign-in server. */
export function LoginRoute({ auth, api, navigate, origin, search }: LoginRouteProps) {
  const [state, setState] = useState<LoginState>(() => initialLoginState(search));
  // Whether this sign-in offers company sign-in, from its details: a refused password sign-in keeps the offer.
  const [companySignIn, setCompanySignIn] = useState(false);
  const deps = useRef<LoginDeps>({ auth, api, navigate });
  const started = useRef(false);

  useEffect(() => {
    // Run once per page load: a hand-off can be used only once.
    if (started.current) return;
    started.current = true;
    void startLogin(deps.current, search).then((next) => {
      if (next.kind === "sign-in" && next.companySignIn) setCompanySignIn(true);
      setState(next);
    });
  }, [search]);

  const onSignedIn = useCallback((interactionId: string, clientName: string) => {
    setState({ kind: "loading" });
    void continueAfterSignIn(deps.current, interactionId, clientName).then(setState);
  }, []);

  return (
    <LoginView state={state} auth={auth} origin={origin} onSignedIn={onSignedIn} companySignIn={companySignIn} navigate={navigate} />
  );
}

export function LoginView({
  state,
  auth,
  origin,
  onSignedIn,
  companySignIn = false,
  navigate = (url) => window.location.assign(url),
  company,
  initialMode = "mentra",
}: {
  state: LoginState;
  auth: AccountAuthClient;
  origin: string;
  onSignedIn: (interactionId: string, clientName: string) => void;
  /** The sign-in offers "Sign in to your organization" (also read from `state`). */
  companySignIn?: boolean;
  navigate?: (url: string) => void;
  /** The company screen's Core calls, for tests. */
  company?: Pick<CompanySignInViewProps, "discover" | "share">;
  /** Which screen a sign-in opens on: the Mentra account's, or the company's. */
  initialMode?: "mentra" | "company";
}) {
  const [mode, setMode] = useState<"mentra" | "company">(initialMode);
  switch (state.kind) {
    case "loading":
      return <Loading label="Checking your sign-in…" />;
    case "redirecting":
      return <Loading label="Signing you in…" />;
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
    case "sign-in": {
      const offered = companySignIn || state.companySignIn === true;
      if (offered && mode === "company") {
        return (
          <CompanySignInView
            key={state.interactionId}
            interactionId={state.interactionId}
            clientName={state.clientName}
            onBack={() => setMode("mentra")}
            navigate={navigate}
            {...company}
          />
        );
      }
      return (
        <SignInView
          key={state.interactionId}
          auth={auth}
          origin={origin}
          interactionId={state.interactionId}
          clientName={state.clientName}
          initialError={state.error}
          companyNotConnected={state.companyNotConnected}
          onSignedIn={() => onSignedIn(state.interactionId, state.clientName)}
          onCompanySignIn={offered ? () => setMode("company") : undefined}
        />
      );
    }
  }
}
