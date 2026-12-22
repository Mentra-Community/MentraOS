import { useState, type FormEvent } from "react";
import { AppleIcon, BuildingIcon, GoogleIcon } from "../brand";
import { signInWithEmail, startSocialSignIn } from "../lib/account-actions";
import type { NotConnectedCompany } from "../lib/company-signin";
import { resetPath, signUpPath } from "../lib/links";
import { MESSAGES } from "../lib/messages";
import type { AccountAuthClient, SocialProvider } from "../lib/supabase";
import { Notice, Page, TextField } from "../ui";

export interface SignInViewProps {
  auth: AccountAuthClient;
  origin: string;
  /** The sign-in (provider interaction) to continue after signing in. */
  interactionId: string;
  /** The site the person is signing in to, from Core's client registry. */
  clientName?: string;
  initialError?: string | null;
  /** The company this browser was signed in with, when it isn't connected any more: why the person is asked to sign in. */
  companyNotConnected?: NotConnectedCompany | null;
  /** Called after a successful email and password sign-in. */
  onSignedIn: () => void;
  /** Offers "Sign in to your organization" (company sign-in with a work email) and opens it. */
  onCompanySignIn?: () => void;
}

export function SignInView({
  auth,
  origin,
  interactionId,
  clientName = "",
  initialError = null,
  companyNotConnected = null,
  onSignedIn,
  onCompanySignIn,
}: SignInViewProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    // What the fields hold, which is also what a password manager or an assistive tool filled in without typing.
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    const result = await signInWithEmail(auth, String(fields.get("email")).trim(), String(fields.get("password")));
    if (result.ok) {
      setPassword("");
      onSignedIn();
      return;
    }
    setBusy(false);
    setError(result.message);
  }

  async function continueWith(provider: SocialProvider) {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await startSocialSignIn(auth, provider, origin, interactionId);
    // On success supabase-js navigates to the provider; keep the buttons disabled.
    if (!result.ok) {
      setBusy(false);
      setError(result.message);
    }
  }

  return (
    <Page title="Sign in to your Mentra account">
      {clientName ? <p className="muted">to continue to {clientName}</p> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      {companyNotConnected && !error ? (
        <Notice tone="error">
          {MESSAGES.companyNotConnected(companyNotConnected.domain)}
          {companyNotConnected.connectUrl ? (
            <>
              , or <a href={companyNotConnected.connectUrl}>connect it</a> if you're an IT admin
            </>
          ) : null}
          .
        </Notice>
      ) : null}
      <form className="form" onSubmit={submit}>
        <TextField id="email" label="Email" type="email" autoComplete="email" value={email} onChange={setEmail} disabled={busy} />
        <TextField
          id="password"
          label="Password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={setPassword}
          disabled={busy}
        />
        <button className="button button-primary" type="submit" disabled={busy}>
          Sign in
        </button>
      </form>
      <p className="divider">or</p>
      <div className="stack">
        <button className="button button-secondary" type="button" disabled={busy} onClick={() => continueWith("google")}>
          <GoogleIcon />
          Continue with Google
        </button>
        <button className="button button-secondary" type="button" disabled={busy} onClick={() => continueWith("apple")}>
          <AppleIcon />
          Continue with Apple
        </button>
        {onCompanySignIn ? (
          <button className="button button-secondary" type="button" disabled={busy} onClick={onCompanySignIn}>
            <BuildingIcon />
            Sign in to your organization
          </button>
        ) : null}
      </div>
      <nav className="links" aria-label="Account help">
        <a href={signUpPath(interactionId)}>Create a Mentra account</a>
        <a href={resetPath(interactionId)}>Forgot your password?</a>
      </nav>
    </Page>
  );
}
