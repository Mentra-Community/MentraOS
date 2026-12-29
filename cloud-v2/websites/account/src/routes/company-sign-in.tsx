import { useState, type FormEvent } from "react";
import { companyFieldError, discoverCompany, microsoftSignInPath, type FoundCompany } from "../lib/company-signin";
import { MESSAGES } from "../lib/messages";
import { Loading, Notice, Page } from "../ui";

export interface CompanySignInViewProps {
  /** The sign-in (provider interaction) Microsoft's sign-in finishes. */
  interactionId: string;
  /** The site the person is signing in to, from Core's client registry. */
  clientName?: string;
  /** Back to the Mentra account buttons. */
  onBack: () => void;
  /** Leaves for Microsoft's sign-in, through the provider's own step on this origin. */
  navigate: (url: string) => void;
  /** Asks Core which company an email belongs to; tests pass a fake. */
  discover?: (email: string) => Promise<FoundCompany>;
  /** Hands the connect link to the system share sheet or the clipboard; tests pass a fake. */
  share?: (url: string) => Promise<"shared" | "copied" | "failed">;
  /** Where the screen starts: the form, unless a test shows another step. */
  initialStep?: CompanyStep;
}

export type CompanyStep =
  | { kind: "form"; error: string | null; personal: boolean }
  | { kind: "busy" }
  | { kind: "leaving"; organizationName: string }
  | { kind: "not-connected"; domain: string; email: string; connectUrl: string | null; connectStartUrl: string | null };

/**
 * "Sign in to your organization": one field, the work email. A company that has connected goes on to its Microsoft
 * sign-in; one that hasn't says its IT team connects it first, with the link to send them, and Microsoft's sign-in for
 * the admin themselves. Everything else (a personal email, a domain Microsoft doesn't know, US Government clouds) stays
 * on the form with a fixed line.
 */
export function CompanySignInView({
  interactionId,
  clientName = "",
  onBack,
  navigate,
  discover = (email) => discoverCompany(email),
  share = shareLink,
  initialStep = { kind: "form", error: null, personal: false },
}: CompanySignInViewProps) {
  const [email, setEmail] = useState("");
  const [step, setStep] = useState<CompanyStep>(initialStep);
  const [shared, setShared] = useState<"copied" | "failed" | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (step.kind !== "form") return;
    const typed = String(new FormData(event.currentTarget).get("work-email") ?? "").trim();
    setStep({ kind: "busy" });
    const found = await discover(typed);
    if (found.kind === "connected") {
      setStep({ kind: "leaving", organizationName: found.organizationName });
      navigate(microsoftSignInPath(interactionId, typed));
      return;
    }
    if (found.kind === "not_connected") {
      const { domain, connectUrl, connectStartUrl } = found;
      setStep({ kind: "not-connected", domain, email: typed.toLowerCase(), connectUrl, connectStartUrl });
      return;
    }
    setStep({ kind: "form", error: companyFieldError(found), personal: found.kind === "personal" });
  }

  if (step.kind === "leaving") return <Loading label={`Opening ${step.organizationName}'s sign-in…`} />;

  if (step.kind === "not-connected") {
    const { connectUrl, connectStartUrl } = step;
    return (
      <Page title="Your organization hasn't set up Mentra yet">
        <p className="muted">
          {connectUrl ? MESSAGES.notConnected(step.domain, step.email) : MESSAGES.notConnectedNoLink(step.domain)}
        </p>
        {shared === "copied" ? <Notice>{MESSAGES.connectLinkCopied}</Notice> : null}
        {shared === "failed" && connectUrl ? (
          <Notice tone="error">
            {MESSAGES.connectLinkNotCopied} <span className="break">{connectUrl}</span>
          </Notice>
        ) : null}
        {connectUrl ? (
          <div className="stack">
            <button
              className="button button-primary"
              type="button"
              onClick={() => void share(connectUrl).then((outcome) => setShared(outcome === "shared" ? null : outcome))}
            >
              Send to your IT team
            </button>
            {/* An older Core names only the connect page. */}
            <a className="button button-secondary" href={connectStartUrl ?? connectUrl}>
              I'm the IT admin
            </a>
          </div>
        ) : null}
        <button className="link-button" type="button" onClick={onBack}>
          Use a Mentra account instead
        </button>
      </Page>
    );
  }

  const busy = step.kind === "busy";
  const error = step.kind === "form" ? step.error : null;
  return (
    <Page title="Sign in to your organization">
      <p className="muted">
        {clientName ? `Enter your work email to continue to ${clientName}.` : "Enter your work email to sign in with your company's account."}
      </p>
      <form className="form" onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor="work-email">Work email</label>
          <input
            id="work-email"
            name="work-email"
            type="email"
            autoComplete="username"
            inputMode="email"
            placeholder="name@company.com"
            value={email}
            required
            disabled={busy}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "work-email-error" : undefined}
            onChange={(event) => {
              setEmail(event.target.value);
              // A new address is a new question: the last answer's line goes.
              if (step.kind === "form" && step.error) setStep({ kind: "form", error: null, personal: false });
            }}
          />
          {error ? (
            <p id="work-email-error" className="field-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        {step.kind === "form" && step.personal ? (
          <button className="button button-secondary" type="button" onClick={onBack}>
            Back to sign-in
          </button>
        ) : (
          <button className="button button-primary" type="submit" disabled={busy}>
            {busy ? (
              <>
                <span className="spinner spinner-small" aria-hidden="true" />
                Finding your organization…
              </>
            ) : (
              "Continue"
            )}
          </button>
        )}
      </form>
      <button className="link-button" type="button" onClick={onBack} disabled={busy}>
        Use a Mentra account instead
      </button>
    </Page>
  );
}

/** The system share sheet where there is one (phones), else the clipboard. */
export async function shareLink(url: string): Promise<"shared" | "copied" | "failed"> {
  const nav = typeof navigator === "undefined" ? undefined : navigator;
  if (nav?.share) {
    try {
      await nav.share({ title: "Connect your organization to Mentra", url });
      return "shared";
    } catch (error) {
      // The person closed the sheet: nothing to say.
      if ((error as Error)?.name === "AbortError") return "shared";
    }
  }
  try {
    await nav!.clipboard.writeText(url);
    return "copied";
  } catch {
    return "failed";
  }
}
