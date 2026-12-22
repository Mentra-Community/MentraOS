import { describe, expect, mock, test } from "bun:test";
import { companyFieldError, DISCOVER_PATH, discoverCompany, microsoftSignInPath } from "./company-signin";
import { MESSAGES } from "./messages";

function respond(status: number, body: unknown) {
  return mock(async (_input: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
}

describe("finding the company of a work email", () => {
  test("posts the email same-origin to Core's discovery, relayed on this origin", async () => {
    const fetchImpl = respond(200, { result: "connected", domain: "acme.test", organizationName: "Acme", signIn: "microsoft" });
    expect(await discoverCompany("bob@acme.test", fetchImpl)).toEqual({ kind: "connected", domain: "acme.test", organizationName: "Acme" });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(DISCOVER_PATH);
    expect(init).toMatchObject({ method: "POST", credentials: "same-origin", cache: "no-store" });
    expect(JSON.parse(init!.body as string)).toEqual({ email: "bob@acme.test" });
  });

  test("each of Core's answers becomes a fixed state", async () => {
    const cases: Array<[number, unknown, unknown]> = [
      [
        200,
        {
          result: "not_connected",
          domain: "acme.test",
          connectUrl: "https://portal.example/connect",
          connectStartUrl: "https://portal.example/api/portal/connect/start?email=bob%40acme.test",
        },
        {
          kind: "not_connected",
          domain: "acme.test",
          connectUrl: "https://portal.example/connect",
          connectStartUrl: "https://portal.example/api/portal/connect/start?email=bob%40acme.test",
        },
      ],
      // An older Core names only the connect page.
      [
        200,
        { result: "not_connected", domain: "acme.test", connectUrl: "https://portal.example/connect?email=bob%40acme.test" },
        { kind: "not_connected", domain: "acme.test", connectUrl: "https://portal.example/connect?email=bob%40acme.test", connectStartUrl: null },
      ],
      [
        200,
        { result: "not_connected", domain: "acme.test", connectUrl: null, connectStartUrl: null },
        { kind: "not_connected", domain: "acme.test", connectUrl: null, connectStartUrl: null },
      ],
      [200, { result: "personal", domain: "gmail.com" }, { kind: "personal", domain: "gmail.com" }],
      [200, { result: "unsupported_cloud", domain: "army.test" }, { kind: "unsupported_cloud", domain: "army.test" }],
      [200, { result: "not_found", domain: "nowhere.test" }, { kind: "not_found", domain: "nowhere.test" }],
      [200, { result: "not_offered" }, { kind: "not_offered" }],
      [503, { result: "unavailable", domain: "flaky.test" }, { kind: "unavailable" }],
      [400, { result: "invalid_email" }, { kind: "invalid_email" }],
      [429, { error: "too_many_requests" }, { kind: "rate-limited" }],
      [500, { error: "x" }, { kind: "error" }],
      [200, { result: "something_new", domain: "acme.test" }, { kind: "error" }],
    ];
    for (const [status, body, expected] of cases) {
      expect(await discoverCompany("bob@acme.test", respond(status, body))).toEqual(expected as never);
    }
    const offline = mock(async () => {
      throw new TypeError("offline");
    });
    expect(await discoverCompany("bob@acme.test", offline)).toEqual({ kind: "error" });
  });

  test("never shows text it can't vouch for: a domain that isn't one, or a link that isn't to connect in the Portal", async () => {
    expect(await discoverCompany("x@y", respond(200, { result: "not_found", domain: "<img src=x>" }))).toEqual({ kind: "error" });
    expect(await discoverCompany("x@y", respond(200, { result: "connected", domain: "acme.test", organizationName: "  " }))).toEqual({
      kind: "error",
    });
    for (const connectUrl of ["javascript:alert(1)", "https://evil.example/phish", "http://portal.example/connect", "https://u:p@portal.example/connect", 7]) {
      expect(await discoverCompany("bob@acme.test", respond(200, { result: "not_connected", domain: "acme.test", connectUrl, connectStartUrl: connectUrl }))).toEqual({
        kind: "not_connected",
        domain: "acme.test",
        connectUrl: null,
        connectStartUrl: null,
      });
    }
    // A local Portal for development.
    expect(
      await discoverCompany("bob@acme.test", respond(200, { result: "not_connected", domain: "acme.test", connectUrl: "http://localhost:5175/connect" })),
    ).toMatchObject({ connectUrl: "http://localhost:5175/connect" });
  });

  test("Microsoft's sign-in starts at the provider's own step for this interaction, with the email as a hint", () => {
    expect(microsoftSignInPath("uid-1234567890", "bob+field@acme.test")).toBe("/interaction/uid-1234567890/microsoft?email=bob%2Bfield%40acme.test");
  });

  test("answers that keep the person on the form have a line; the two that move on have none", () => {
    expect(companyFieldError({ kind: "personal", domain: "gmail.com" })).toBe(MESSAGES.personalEmail);
    expect(companyFieldError({ kind: "not_found", domain: "acme.test" })).toBe(
      "We couldn't find a work account for acme.test. Check the email, or use a Mentra account instead.",
    );
    expect(companyFieldError({ kind: "unsupported_cloud", domain: "army.test" })).toContain("US Government");
    expect(companyFieldError({ kind: "unavailable" })).toBe(MESSAGES.microsoftUnavailable);
    expect(companyFieldError({ kind: "invalid_email" })).toBe(MESSAGES.workEmailInvalid);
    expect(companyFieldError({ kind: "rate-limited" })).toBe(MESSAGES.rateLimited);
    expect(companyFieldError({ kind: "connected", domain: "acme.test", organizationName: "Acme" })).toBeNull();
    expect(companyFieldError({ kind: "not_connected", domain: "acme.test", connectUrl: null, connectStartUrl: null })).toBeNull();
  });
});
