/**
 * @fileoverview Company sign-in's shared vocabulary: what Core's `POST /api/client/auth/discover` answers for a
 * work email, and the personal email providers that are never a company. The Mentra App checks the list before
 * asking Core; Core checks it again for any client.
 */

/** What `POST …/discover` answers (`core/src/services/microsoft/find-company.service.ts`). */
export type CompanyDiscovery =
  | {result: "connected"; domain: string; organizationName: string; signIn: "microsoft"}
  | {result: "not_connected"; domain: string; connectUrl: string | null}
  | {result: "personal"; domain: string}
  | {result: "unsupported_cloud"; domain: string}
  | {result: "not_found"; domain: string}
  | {result: "unavailable"; domain: string}
  | {result: "invalid_email"}
  | {result: "not_offered"};

/** Personal email providers: an address at one of them is a Mentra account, never a company's. */
export const PERSONAL_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "passport.com",
  "hotmail.co.uk", "hotmail.fr", "hotmail.de", "hotmail.it", "hotmail.es", "outlook.fr", "outlook.de", "live.co.uk",
  "live.fr", "live.nl", "windowslive.com", "yahoo.com", "yahoo.co.uk", "yahoo.fr", "yahoo.de", "yahoo.co.jp",
  "ymail.com", "rocketmail.com", "aol.com", "aim.com", "icloud.com", "me.com", "mac.com", "proton.me",
  "protonmail.com", "protonmail.ch", "pm.me", "gmx.com", "gmx.net", "gmx.de", "web.de", "mail.com", "zoho.com",
  "zohomail.com", "yandex.com", "yandex.ru", "mail.ru", "qq.com", "163.com", "126.com", "sina.com", "naver.com",
  "hey.com", "fastmail.com", "tutanota.com", "tuta.io", "comcast.net", "verizon.net", "att.net", "sbcglobal.net",
  "bellsouth.net", "cox.net", "charter.net", "earthlink.net", "orange.fr", "free.fr", "laposte.net", "t-online.de",
  "libero.it", "virgilio.it", "btinternet.com", "sky.com", "ziggo.nl", "kpnmail.nl", "telenet.be", "skynet.be",
]);

/** Whether `domain` (lowercase, as typed after the `@`) is a personal email provider. */
export function isPersonalEmailDomain(domain: string): boolean {
  return PERSONAL_EMAIL_DOMAINS.has(domain.trim().toLowerCase().replace(/\.$/, ""));
}
