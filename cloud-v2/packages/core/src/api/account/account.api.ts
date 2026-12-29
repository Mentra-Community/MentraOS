/**
 * @fileoverview Mentra first-party account endpoints (issue 019).
 * Mounted at /api/account. Contract: docs/issues/019-mentra-account-auth/spec.md.
 */
import { DECLARED_AGE_MAX, DECLARED_AGE_MIN, DeclaredAgeRequestSchema } from "@mentra/cloud-protocol";
import { Hono } from "hono";
import type { AppContext, AppEnv } from "../../types/hono.types";
import { InvalidRequest } from "../../types/oauth.types";
import { userAuth } from "../middleware/user-auth.middleware";
import { UserModel } from "../../models/user.model";
import * as account from "../../services/account/account.service";
import { AccountError } from "../../services/account/account-error";
import { readDeclaredAge, setDeclaredAge } from "../../services/account/declared-age.service";
import { accountRateLimit } from "./rate-limit";
import {
  revokeSession,
  revokeAllSessionsForUser,
  mintAccountSubjectToken,
} from "../../services/session.service";

const app = new Hono<AppEnv>();

// === Unauthenticated ===
// Every route carries per-IP (+ per-email where a body has one) limits per
// spec.md; credential and email-sending flows get the tightest windows.

app.post(
  "/signup",
  accountRateLimit({ scope: "signup", limit: 5, windowSec: 300, perEmail: true }),
  async (c) => {
    const { email, password } = await creds(c);
    await account.signup(email, password);
    return c.json({ status: "verification_sent" }, 202);
  },
);

app.post(
  "/verify/resend",
  accountRateLimit({ scope: "resend", limit: 5, windowSec: 300, perEmail: true }),
  async (c) => {
    const { email } = await emailOnly(c);
    await account.resendVerification(email);
    return c.json({ status: "verification_sent" }, 202);
  },
);

app.post(
  "/login",
  accountRateLimit({ scope: "login", limit: 10, windowSec: 60, perEmail: true }),
  async (c) => {
    const { email, password } = await creds(c);
    return c.json(await account.login(email, password));
  },
);

app.post(
  "/password/forgot",
  accountRateLimit({ scope: "forgot", limit: 5, windowSec: 300, perEmail: true }),
  async (c) => {
    const { email } = await emailOnly(c);
    await account.requestPasswordReset(email);
    return c.json({ status: "verification_sent" }, 202);
  },
);

app.post(
  "/password/reset",
  accountRateLimit({ scope: "reset", limit: 10, windowSec: 300, perEmail: true }),
  async (c) => {
    const body = await json(c);
    const email = str(body.email);
    const code = str(body.code);
    const newPassword = str(body.newPassword);
    if (!email || !code || !newPassword) throw new InvalidRequest("email, code, newPassword required");
    // The sign-in page resets without signing in: it never holds a phone session.
    if (body.signIn === false) {
      await account.resetPassword(email, code, newPassword, { signIn: false });
      c.header("cache-control", "no-store");
      return c.json({ status: "password_updated" });
    }
    return c.json(await account.resetPassword(email, code, newPassword));
  },
);

// === Authenticated ===

app.post(
  "/logout",
  accountRateLimit({ scope: "logout", limit: 30, windowSec: 60 }),
  userAuth,
  async (c) => {
    const u = c.var.user!;
    const { everywhere } = await json(c);
    if (everywhere) {
      await revokeAllSessionsForUser({ mentraUserId: u.mentraUserId });
    } else {
      await revokeSession({
        sessionId: u.sessionId,
        accessToken: { jti: u.accessTokenJti, expiresAt: u.accessTokenExpiresAt },
      });
    }
    return c.body(null, 204);
  },
);

app.get("/me", userAuth, async (c) => {
  const u = c.var.user!;
  const tenantUserId = await tenantUserIdFor(u.mentraUserId);
  const [identity, declared] = await Promise.all([
    account.me(u.mentraUserId, tenantUserId),
    readDeclaredAge(u.mentraUserId),
  ]);
  // It carries the declared age, which no cache may keep past a later answer or the account's deletion.
  c.header("cache-control", "no-store");
  return c.json({ ...identity, ...declared });
});

// The age the person declared, with when they declared it (`declared-age.ts` in @mentra/cloud-protocol). An app asks
// once, when a miniapp rated above its own App Store rating first installs or opens. Any signed-in account may keep
// one, a Mentra account or not, since every app built on the engine gates the same way. It is never put in a token
// or sent to a miniapp.
app.get("/declared-age", userAuth, async (c) => {
  c.header("cache-control", "no-store");
  return c.json(await readDeclaredAge(c.var.user!.mentraUserId));
});

app.put(
  "/declared-age",
  accountRateLimit({ scope: "declaredage", limit: 10, windowSec: 60 }),
  userAuth,
  async (c) => {
    const parsed = DeclaredAgeRequestSchema.safeParse(await json(c));
    if (!parsed.success) {
      throw new InvalidRequest(`age must be a whole number from ${DECLARED_AGE_MIN} to ${DECLARED_AGE_MAX}`);
    }
    c.header("cache-control", "no-store");
    return c.json(await setDeclaredAge(c.var.user!.mentraUserId, parsed.data.age));
  },
);

// The device's cloud-client fetches a fresh short-lived subject token from here
// (authenticated by the current V2 session) and exchanges it at the public
// /api/client/auth/exchange, exactly as an external OEM's app would. This is the
// OEM-backend "mint a subject token for my app" surface.
app.post("/subject-token", userAuth, async (c) => {
  const u = c.var.user!;
  const tenantUserId = await tenantUserIdFor(u.mentraUserId);
  const token = await mintAccountSubjectToken({ tenantUserId, phoneSessionId: u.sessionId });
  return c.json({ token, type: "oem-jwt" });
});

// Authenticated, but still limited: these re-verify a password or consume a
// short numeric code, so a stolen session must not get unlimited guesses.
app.post(
  "/password/change",
  accountRateLimit({ scope: "pwchange", limit: 10, windowSec: 300 }),
  userAuth,
  async (c) => {
    const u = c.var.user!;
    const body = await json(c);
    const currentPassword = str(body.currentPassword);
    const newPassword = str(body.newPassword);
    if (!currentPassword || !newPassword) throw new InvalidRequest("currentPassword, newPassword required");
    const { tenantUserId, email } = await authedIdentity(u.mentraUserId);
    await account.changePassword(u.mentraUserId, tenantUserId, currentPassword, newPassword, email, u.sessionId);
    return c.body(null, 204);
  },
);

app.post(
  "/email/change",
  accountRateLimit({ scope: "emchange", limit: 5, windowSec: 300, perEmail: true }),
  userAuth,
  async (c) => {
    const u = c.var.user!;
    const body = await json(c);
    const newEmail = str(body.newEmail);
    const password = str(body.password);
    if (!newEmail || !password) throw new InvalidRequest("newEmail, password required");
    const { tenantUserId, email } = await authedIdentity(u.mentraUserId);
    await account.requireOpenPhoneSession(u.mentraUserId, u.sessionId);
    await account.requestEmailChange(tenantUserId, email, password, newEmail);
    return c.json({ status: "verification_sent" }, 202);
  },
);

app.post(
  "/email/change/confirm",
  accountRateLimit({ scope: "emconfirm", limit: 10, windowSec: 300 }),
  userAuth,
  async (c) => {
    const u = c.var.user!;
    const body = await json(c);
    const code = str(body.code);
    if (!code) throw new InvalidRequest("code required");
    const tenantUserId = await tenantUserIdFor(u.mentraUserId);
    await account.confirmEmailChange(u.mentraUserId, tenantUserId, code, u.sessionId);
    return c.body(null, 204);
  },
);

app.post(
  "/delete/request",
  accountRateLimit({ scope: "delrequest", limit: 5, windowSec: 300 }),
  userAuth,
  async (c) => {
    const u = c.var.user!;
    const { tenantUserId, email } = await authedIdentity(u.mentraUserId);
    await account.requestAccountDeletion(email, tenantUserId);
    return c.json({ status: "verification_sent" }, 202);
  },
);

app.post(
  "/delete/confirm",
  accountRateLimit({ scope: "delconfirm", limit: 10, windowSec: 300 }),
  userAuth,
  async (c) => {
    const u = c.var.user!;
    const body = await json(c);
    const code = str(body.code);
    if (!code) throw new InvalidRequest("code required");
    const tenantUserId = await tenantUserIdFor(u.mentraUserId);
    await account.confirmAccountDeletion(u.mentraUserId, tenantUserId, code);
    return c.body(null, 204);
  },
);

// A company account deletes its Mentra data with a fresh Microsoft token for the same person, not an emailed code
// (`deleteCompanyAccount`). Its own route, since every route above is a Mentra account's (`tenantUserIdFor`).
app.post(
  "/delete/company",
  accountRateLimit({ scope: "delcompany", limit: 10, windowSec: 300 }),
  userAuth,
  async (c) => {
    const body = await json(c);
    const microsoftToken = str(body.microsoftToken);
    if (!microsoftToken) throw new InvalidRequest("microsoftToken required");
    await account.deleteCompanyAccount(c.var.user!.mentraUserId, microsoftToken);
    return c.body(null, 204);
  },
);

// === helpers ===

async function json(c: AppContext): Promise<Record<string, unknown>> {
  try {
    const b = await c.req.json();
    if (b && typeof b === "object") return b as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new InvalidRequest("request body must be a JSON object");
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

async function creds(c: AppContext): Promise<{ email: string; password: string }> {
  const b = await json(c);
  const email = str(b.email);
  const password = typeof b.password === "string" ? b.password : "";
  if (!email || !password) throw new InvalidRequest("email and password required");
  return { email, password };
}

async function emailOnly(c: AppContext): Promise<{ email: string }> {
  const b = await json(c);
  const email = str(b.email);
  if (!email) throw new InvalidRequest("email required");
  return { email };
}

async function tenantUserIdFor(mentraUserId: string): Promise<string> {
  const user = await UserModel.findOne({ mentraUserId }).lean();
  if (!user) throw new InvalidRequest("user not found");
  // Every authenticated account route resolves identity through here, so this
  // is the single gate keeping external-OEM sessions out of the first-party
  // account surface. Without it, an OEM-authenticated user could hit
  // /subject-token and mint themselves a `mentra` session.
  if (user.tenantId !== "mentra") {
    throw new AccountError(
      "unauthorized_client",
      "account endpoints require a Mentra first-party session",
      403,
    );
  }
  return user.tenantUserId;
}

async function authedIdentity(mentraUserId: string): Promise<{ tenantUserId: string; email: string }> {
  const tenantUserId = await tenantUserIdFor(mentraUserId);
  const identity = await account.me(mentraUserId, tenantUserId);
  if (!identity.email) throw new InvalidRequest("account email unavailable");
  return { tenantUserId, email: identity.email };
}

export default app;
