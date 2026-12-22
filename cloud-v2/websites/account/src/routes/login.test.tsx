import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MESSAGES } from "../lib/messages";
import { createFakeAuth } from "../test-support/fake-auth";
import { LoginView } from "./login";

const auth = createFakeAuth({ session: null });
const render = (state: Parameters<typeof LoginView>[0]["state"]) =>
  renderToStaticMarkup(<LoginView state={state} auth={auth} origin="https://account.example" onSignedIn={() => undefined} />);

describe("the login route's views", () => {
  test("sign-in: email and password, Google and Apple, and sign-up and reset links that keep the sign-in", () => {
    const html = render({ kind: "sign-in", interactionId: "uid-1234567890", clientName: "Mentra admin portal", error: null });
    expect(html).toContain("Sign in to your Mentra account");
    expect(html).toContain("to continue to Mentra admin portal");
    expect(html).toContain("Continue with Google");
    expect(html).toContain("Continue with Apple");
    expect(html).toContain('href="/signup?interaction=uid-1234567890"');
    expect(html).toContain('href="/reset?interaction=uid-1234567890"');
  });

  test("signed out because the company isn't connected any more: says so, with the connect page for an IT admin", () => {
    const signIn = { kind: "sign-in", interactionId: "uid-1234567890", clientName: "Mentra Portal", error: null } as const;
    const connectUrl = "https://portal.example/connect?email=bob%40acme.test";
    const html = render({ ...signIn, companyNotConnected: { domain: "acme.test", connectUrl } });
    expect(html.replace(/<[^>]+>/g, "")).toContain("acme.test isn&#x27;t connected to Mentra. Use another account, or connect it if you&#x27;re an IT admin.");
    expect(html).toContain(`href="${connectUrl}"`);
    expect(html).toContain("Continue with Google");
    // Without a Portal to connect it in, or a domain to name.
    const bare = render({ ...signIn, companyNotConnected: { domain: null, connectUrl: null } });
    expect(bare.replace(/<[^>]+>/g, "")).toContain("Your organization isn&#x27;t connected to Mentra. Use another account.");
    expect(render(signIn)).not.toContain("connected to Mentra");
  });

  test("fixed text for an invalid link, an expired sign-in, an error and a refusal", () => {
    expect(render({ kind: "invalid" })).toContain(MESSAGES.invalidLink);
    expect(render({ kind: "expired" })).toContain(MESSAGES.signInExpired);
    expect(render({ kind: "error" })).toContain(MESSAGES.authorizeFailed);
    expect(render({ kind: "sign-in", interactionId: "uid-1234567890", clientName: "", error: MESSAGES.signInRefused })).toContain(
      MESSAGES.signInRefused,
    );
  });
});
