import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MESSAGES } from "../lib/messages";
import { createFakeAuth } from "../test-support/fake-auth";
import { CompanySignInView, type CompanyStep } from "./company-sign-in";
import { LoginView } from "./login";

const auth = createFakeAuth({ session: null });
const signIn = { kind: "sign-in" as const, interactionId: "uid-1234567890", clientName: "Mentra Portal", error: null };

function company(step?: CompanyStep) {
  return renderToStaticMarkup(
    <CompanySignInView interactionId="uid-1234567890" clientName="Mentra Portal" onBack={() => undefined} navigate={() => undefined} initialStep={step} />,
  );
}

describe("Sign in to your organization", () => {
  test("offered beside the Mentra account's buttons only when Core offers company sign-in", () => {
    const offered = renderToStaticMarkup(
      <LoginView state={{ ...signIn, companySignIn: true }} auth={auth} origin="https://account.example" onSignedIn={() => undefined} />,
    );
    expect(offered).toContain("Sign in to your organization");
    expect(offered).toContain("Continue with Google");
    expect(offered).toContain("Sign in to your Mentra account");
    const remembered = renderToStaticMarkup(
      <LoginView state={signIn} companySignIn auth={auth} origin="https://account.example" onSignedIn={() => undefined} />,
    );
    expect(remembered).toContain("Sign in to your organization");
    const notOffered = renderToStaticMarkup(<LoginView state={signIn} auth={auth} origin="https://account.example" onSignedIn={() => undefined} />);
    expect(notOffered).not.toContain("Sign in to your organization");
    // There is no Microsoft button: the work email decides.
    expect(offered).not.toContain("Microsoft");
  });

  test("the company screen: one work email field, Continue, and the way back", () => {
    const html = renderToStaticMarkup(
      <LoginView
        state={{ ...signIn, companySignIn: true }}
        initialMode="company"
        auth={auth}
        origin="https://account.example"
        onSignedIn={() => undefined}
      />,
    );
    expect(html).toContain("<h1>Sign in to your organization</h1>");
    expect(html).toContain("Enter your work email to continue to Mentra Portal.");
    expect(html).toContain('<label for="work-email">Work email</label>');
    expect(html).toContain(">Continue<");
    expect(html).toContain("Use a Mentra account instead");
    expect(html).not.toContain("Password");
  });

  test("answers that stay on the form say why under the field; a personal email offers the way back instead of Continue", () => {
    const notFound = company({ kind: "form", error: MESSAGES.companyNotFound("acme.test"), personal: false });
    expect(notFound).toContain("We couldn&#x27;t find a work account for acme.test.");
    expect(notFound).toContain('aria-invalid="true"');
    expect(notFound).toContain(">Continue<");
    const personal = company({ kind: "form", error: MESSAGES.personalEmail, personal: true });
    expect(personal).toContain("This is a personal email. Sign in with it as a Mentra account.");
    expect(personal).toContain(">Back to sign-in<");
    expect(personal).not.toContain(">Continue<");
  });

  test("while Core looks: the button says so and nothing can be sent twice", () => {
    const html = company({ kind: "busy" });
    expect(html).toContain("Finding your organization…");
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
  });

  test("a connected company: on to its Microsoft sign-in", () => {
    expect(company({ kind: "leaving", organizationName: "Acme" })).toContain("Opening Acme&#x27;s sign-in…");
  });

  test("a company that hasn't connected: its IT team connects it, with the link to send and the admin's own way in", () => {
    const connectUrl = "https://portal.example/connect";
    const connectStartUrl = "https://portal.example/api/portal/connect/start?email=bob%40acme.test";
    const html = company({ kind: "not-connected", domain: "acme.test", email: "bob@acme.test", connectUrl, connectStartUrl });
    expect(html).toContain("Your organization hasn&#x27;t set up Mentra yet");
    expect(html).toContain("Your IT team needs to connect acme.test to Mentra before you can sign in with bob@acme.test.");
    expect(html).toContain(">Send to your IT team<");
    expect(html).toContain(`href="${connectStartUrl}">I&#x27;m the IT admin<`);
    expect(html).toContain("Use a Mentra account instead");
    // An older Core names only the connect page: the admin starts there.
    const older = company({ kind: "not-connected", domain: "acme.test", email: "bob@acme.test", connectUrl, connectStartUrl: null });
    expect(older).toContain(`href="${connectUrl}">I&#x27;m the IT admin<`);
    // A Core without a Portal has no link to send.
    const noPortal = company({ kind: "not-connected", domain: "acme.test", email: "bob@acme.test", connectUrl: null, connectStartUrl: null });
    expect(noPortal).toContain("Ask your IT team to connect acme.test to Mentra.");
    expect(noPortal).not.toContain("Send to your IT team");
  });
});
