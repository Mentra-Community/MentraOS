import { afterEach, expect, test } from "bun:test";
import { isInternalReporterEmail, isAdminEmail, isOrganizationAdminEmail } from "./admin-email-policy";

const savedEmails = process.env.CLOUD_CORE_ADMIN_EMAILS;
const savedDomains = process.env.CLOUD_CORE_ADMIN_EMAIL_DOMAINS;
afterEach(() => {
  if (savedEmails === undefined) delete process.env.CLOUD_CORE_ADMIN_EMAILS;
  else process.env.CLOUD_CORE_ADMIN_EMAILS = savedEmails;
  if (savedDomains === undefined) delete process.env.CLOUD_CORE_ADMIN_EMAIL_DOMAINS;
  else process.env.CLOUD_CORE_ADMIN_EMAIL_DOMAINS = savedDomains;
});

test("admin matching normalizes allowlists and preserves exact mailbox and domain boundaries", () => {
  process.env.CLOUD_CORE_ADMIN_EMAILS = " Named@personal.test , api-key@service.local ";
  process.env.CLOUD_CORE_ADMIN_EMAIL_DOMAINS = " company.test, @SECOND.test ";
  for (const email of [" NAMED@PERSONAL.TEST ", "api-key@service.local", "user@company.test", "user@second.test"]) {
    expect(isAdminEmail(email)).toBe(true);
  }
  for (const email of ["other@personal.test", "user@sub.company.test", "user@company.test.evil.test", "user@notcompany.test"]) {
    expect(isAdminEmail(email)).toBe(false);
  }
});

test("listed addresses match exactly, tags included", () => {
  process.env.CLOUD_CORE_ADMIN_EMAILS = "example-admin@gmail.com, named@personal.test";
  delete process.env.CLOUD_CORE_ADMIN_EMAIL_DOMAINS;
  expect(isAdminEmail(" EXAMPLE-ADMIN@GMAIL.COM ")).toBe(true);
  for (const email of ["example-admin+test@gmail.com", " EXAMPLE-ADMIN+one+two@GMAIL.COM ", "named+test@personal.test",
    "example-admin+@gmail.com", "+test@gmail.com", "example-admin+test@evil@gmail.com"]) {
    expect(isAdminEmail(email)).toBe(false);
  }
});

test("a report from an admin's tagged address counts as internal", () => {
  process.env.CLOUD_CORE_ADMIN_EMAILS = "example-admin@gmail.com, named@personal.test";
  delete process.env.CLOUD_CORE_ADMIN_EMAIL_DOMAINS;
  for (const email of ["example-admin@gmail.com", "example-admin+test@gmail.com",
    " EXAMPLE-ADMIN+one+two@GMAIL.COM ", "named+test@personal.test"]) {
    expect(isInternalReporterEmail(email)).toBe(true);
  }
  for (const email of ["example-admin2+test@gmail.com", "other+example-admin@gmail.com",
    "example-admin+test@evil.test", "example-admin+test@gmail.com.evil.test",
    "example-admin+@gmail.com", "example-admin+test@evil@gmail.com",
    "example-admin+test @gmail.com", "+test@gmail.com"]) {
    expect(isInternalReporterEmail(email)).toBe(false);
  }
  process.env.CLOUD_CORE_ADMIN_EMAILS = "";
  expect(isInternalReporterEmail("example-admin+test@gmail.com")).toBe(false);
});

test("an explicitly allowlisted tagged address does not allow its base or sibling aliases", () => {
  process.env.CLOUD_CORE_ADMIN_EMAILS = "named+specific@personal.test";
  delete process.env.CLOUD_CORE_ADMIN_EMAIL_DOMAINS;
  expect(isAdminEmail("named+specific@personal.test")).toBe(true);
  expect(isAdminEmail("named@personal.test")).toBe(false);
  expect(isAdminEmail("named+other@personal.test")).toBe(false);
});

test("missing allowlists fail closed and changes are read at use time", () => {
  delete process.env.CLOUD_CORE_ADMIN_EMAILS;
  delete process.env.CLOUD_CORE_ADMIN_EMAIL_DOMAINS;
  expect(isAdminEmail("user@mentraglass.com")).toBe(false);
  process.env.CLOUD_CORE_ADMIN_EMAILS = "user@personal.test";
  expect(isAdminEmail("user@personal.test")).toBe(true);
  process.env.CLOUD_CORE_ADMIN_EMAILS = "";
  expect(isAdminEmail("user@personal.test")).toBe(false);
});

test("with no allowlisted domain, a company address counts only when it is listed itself", () => {
  process.env.CLOUD_CORE_ADMIN_EMAILS = "listed@mentraglass.com, listed@mentra.glass";
  for (const domains of [undefined, "", " , "]) {
    if (domains === undefined) delete process.env.CLOUD_CORE_ADMIN_EMAIL_DOMAINS;
    else process.env.CLOUD_CORE_ADMIN_EMAIL_DOMAINS = domains;
    for (const domain of ["mentraglass.com", "mentra.glass"]) {
      expect(isAdminEmail(`listed@${domain}`)).toBe(true);
      for (const local of ["someone", "someone+test", "listed+test"]) {
        expect(isAdminEmail(`${local}@${domain}`)).toBe(false);
        expect(isOrganizationAdminEmail({ tenantId: "mentra", email: `${local}@${domain}`, verified: true })).toBe(false);
      }
    }
  }
});

test("a company directory's person is never an Organization Admin, whatever their verified email", () => {
  process.env.CLOUD_CORE_ADMIN_EMAILS = "named@personal.test";
  process.env.CLOUD_CORE_ADMIN_EMAIL_DOMAINS = "mentra.glass, mentraglass.com";
  // Mentra's own directory, or any other: Microsoft's xms_edov says only that the directory verified the domain.
  for (const tenantId of ["entra:2e7662c0-0000-4000-8000-000000000000", "entra:72f988bf-86f1-41af-91ab-2d7cd011db47", "entra:"]) {
    for (const email of ["alex@mentra.glass", "alex@mentraglass.com", "named@personal.test"]) {
      expect(isOrganizationAdminEmail({ tenantId, email, verified: true })).toBe(false);
    }
  }
});

test("the Mentra account's sign-ins and a Private Cloud's provider still make Organization Admins", () => {
  process.env.CLOUD_CORE_ADMIN_EMAILS = "named@personal.test";
  process.env.CLOUD_CORE_ADMIN_EMAIL_DOMAINS = "mentra.glass, mentraglass.com";
  for (const email of ["alex@mentra.glass", "alex@mentraglass.com", "named@personal.test"]) {
    expect(isOrganizationAdminEmail({ tenantId: "mentra", email, verified: true })).toBe(true);
    expect(isOrganizationAdminEmail({ tenantId: "contoso", email, verified: true })).toBe(true);
    // A record with no account behind it (a converted legacy admin key's address) is judged by its address.
    expect(isOrganizationAdminEmail({ tenantId: null, email, verified: true })).toBe(true);
    expect(isOrganizationAdminEmail({ tenantId: "mentra", email, verified: false })).toBe(false);
  }
  expect(isOrganizationAdminEmail({ tenantId: "mentra", email: "alex@example.com", verified: true })).toBe(false);
});
