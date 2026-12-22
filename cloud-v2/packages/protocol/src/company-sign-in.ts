/**
 * @fileoverview Company sign-in's shared vocabulary: what Core's `POST /api/client/auth/discover` answers for a
 * work email, and the personal email providers that are never a company. The Mentra App checks the list before
 * asking Core; Core checks it again for any client.
 */

/** What `POST …/discover` answers (`core/src/services/microsoft/find-company.service.ts`). */
export type CompanyDiscovery =
  | {result: "connected"; domain: string; organizationName: string; signIn: "microsoft"}
  /**
   * `connectUrl` is the Portal's connect page, to send to the company's IT team: it never carries the email typed.
   * `connectStartUrl` is for the person themselves, as the IT admin: Microsoft's sign-in to connect the company, with
   * that email. An older Core doesn't send it.
   */
  | {result: "not_connected"; domain: string; connectUrl: string | null; connectStartUrl?: string | null}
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

/**
 * The delegated permissions Mentra's multitenant Microsoft app lists (`requiredResourceAccess`), which a company's
 * admin approves for everyone at connect. `deploy/azure/hosted-app/register.ts` puts them on the app registration;
 * Core records them on the directory's connection when it connects, and Settings asks a directory that approved an
 * older set to reconnect. Change the registration with `register.ts` before a change here ships.
 *
 * Microsoft Graph: sign-in, then the directory search the Mentra App answers miniapps' `contacts.search` with:
 * `User.Read.All` for colleagues with their job titles, departments and offices, `People.Read` for the people the
 * person works with most, and `Presence.Read.All` for whether they're available.
 */
export const COMPANY_GRAPH_PERMISSIONS = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "User.Read",
  "User.Read.All",
  "People.Read",
  "Presence.Read.All",
] as const;

/** Azure Communication Services' application ID, the same in every directory. */
export const ACS_APP_ID = "1fd5118e-2576-4263-8130-9503064c837a";

/** Azure Communication Services: Teams calling as the person who's signed in. */
export const COMPANY_ACS_PERMISSIONS = ["Teams.ManageCalls", "Teams.ManageChats"] as const;

/**
 * Every permission an admin approves at connect, as Core records it on the connection: `graph/<name>` or
 * `acs/<name>`. Mentra's own `mentra.session` scope and `Connect` role never change, so they aren't listed.
 */
export const COMPANY_APPROVED_PERMISSIONS: readonly string[] = [
  ...COMPANY_GRAPH_PERMISSIONS.map(name => `graph/${name}`),
  ...COMPANY_ACS_PERMISSIONS.map(name => `acs/${name}`),
];

/** Microsoft Mobile Application Management, the Microsoft service Intune's app protection runs on: its application ID. */
export const INTUNE_MAM_APP_ID = "0a5f63c0-b750-4f38-a71c-4fc0d58b89e2";

/**
 * What the Intune App SDK in the Mentra App asks Microsoft for (delegated, on `INTUNE_MAM_APP_ID`). It is on neither
 * the app registration nor `COMPANY_APPROVED_PERMISSIONS`: `/adminconsent` asks for everything the registration
 * lists, and Microsoft refuses the whole approval when one of the services isn't in the company's directory, so
 * listing it would keep companies without Intune from connecting at all. A company that uses Intune approves it on
 * its own, from the Portal's Company sign-in settings (`core/src/services/microsoft/intune-approval.service.ts`).
 */
export const COMPANY_INTUNE_PERMISSION = "DeviceManagementManagedApps.ReadWrite";

/** The Intune permission as Core records it on the connection, beside the ones approved at connect. */
export const COMPANY_INTUNE_APPROVED_PERMISSION = `mam/${COMPANY_INTUNE_PERMISSION}`;

/** The permissions Mentra asks for now that `approved` lacks; all of them when `approved` is unknown. */
export function newCompanyPermissions(approved: readonly string[] | null | undefined): string[] {
  if (!approved) return [...COMPANY_APPROVED_PERMISSIONS];
  const had = new Set(approved);
  return COMPANY_APPROVED_PERMISSIONS.filter(permission => !had.has(permission));
}
