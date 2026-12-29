/**
 * @fileoverview Reports API integration tests.
 *
 * Covers the artifact asset store (screenshot and log payloads land in blob
 * storage described by `report_assets` rows, while the `reports` document
 * keeps metadata only) and the upload size limits (per-file, file count, and
 * the router-wide body cap).
 *
 * Wires the core in-process via app.fetch and authenticates through the real
 * Supabase-subject token exchange, mirroring auth.mentra-user-exchange tests.
 *
 * Safety: the test connects through `localTestMongoUrl` (loopback only, random
 * database name, ignores `MONGO_URL`) and asserts the live connection is on
 * that database before any destructive call. It clears the report collections
 * before each case and drops the database in `afterAll`, only if the check
 * passed.
 *
 * Run: `CLOUD_V2_TEST_MONGO_URL=mongodb://127.0.0.1:27017 bun test tests/reports.integration.test.ts`
 */

import crypto from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

// Crypto material and the storage root must be set BEFORE core reads them.
// Signing keys are loaded lazily and the report service creates its storage
// provider on first use, so setting env at module evaluation is early enough.
const STORAGE_DIR = join(tmpdir(), `mentra-reports-test-${process.pid}`);
{
  const { privateKey: nodePriv, publicKey: nodePub } =
    crypto.generateKeyPairSync("ed25519");
  process.env.MENTRA_JWT_PRIVATE_KEY = stripPemWrap(
    nodePriv.export({ type: "pkcs8", format: "pem" }).toString(),
  );
  process.env.MENTRA_JWT_PUBLIC_KEY = stripPemWrap(
    nodePub.export({ type: "spki", format: "pem" }).toString(),
  );
  process.env.REFRESH_TOKEN_PEPPER ??= "test-pepper-not-for-production";
  process.env.SUPABASE_JWT_SECRET = "test-supabase-secret-not-for-production";
  process.env.SUPABASE_URL = "https://testproj.supabase.co";
  process.env.CLOUD_CORE_LOCAL_STORAGE_DIR = STORAGE_DIR;
  // Only the Slack notification tests opt in to the mocked bot. Everything
  // else must run with the notifier disabled, whatever the shell env says.
  delete process.env.CLOUD_REPORTS_SLACK_WEBHOOK_URL;
  delete process.env.CLOUD_REPORTS_SLACK_WEBHOOK_AUTOMATIC_URL;
  delete process.env.CLOUD_REPORTS_SLACK_BOT_TOKEN;
  delete process.env.CLOUD_REPORTS_SLACK_CHANNEL_ID;
  delete process.env.CLOUD_REPORTS_SLACK_CHANNEL_ID_AUTOMATIC;
  delete process.env.CLOUD_REPORTS_SLACK_CHANNEL_ID_INTERNAL;
  delete process.env.CLOUD_REPORTS_SLACK_CHANNEL_ID_TESTING;
}

// eslint-disable-next-line import/first
import {
  connectMongo,
  disconnectMongo,
  mongoReadinessCheck,
} from "../packages/core/src/connections/mongo.connection";
import { createApp } from "../packages/core/src/api/app";
import { ReportModel } from "../packages/core/src/models/report.model";
import { ReportAssetModel } from "../packages/core/src/models/report-asset.model";
import { UserModel } from "../packages/core/src/models/user.model";
import { RefreshTokenModel } from "../packages/core/src/models/refresh-token.model";
import { SeenJtiModel } from "../packages/core/src/models/seen-jti.model";
import { RevokedJtiModel } from "../packages/core/src/models/revoked-jti.model";
import { committedReadWait, getReport, incidentReportId, listReports, resetReportStorage } from "../packages/core/src/services/report.service";
import {
  createStorageService,
  sha256Hex,
  StorageService,
} from "../packages/core/src/services/storage/storage.service";
import { resetCoreKeyCaches } from "./support/key-caches";
import { assertConnectedTo, localTestMongoUrl } from "./support/local-mongo";

// Mirrors the limits in api/client/reports.api.ts.
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_ATTACHMENT_BYTES = 20 * 1024 * 1024;
// Genuine synthetic silent H264 MP4 (64x64, 10 frames, no audio), written by
// AVFoundation. It exercises a real encoded file end to end; browser playback
// is still qualified separately.
const H264_FIXTURE = new URL("./fixtures/synthetic-silent-h264-64x64-10f.mp4", import.meta.url);
const MAX_ATTACHMENT_FILES = 5;
const MAX_REQUEST_BODY_BYTES =
  MAX_ATTACHMENT_BYTES * MAX_ATTACHMENT_FILES + 1024 * 1024;

const REPORTS_PATH = "http://localhost/api/client/reports";

const databaseUrl = localTestMongoUrl("reports");
// Set only once the live connection is confirmed to be our random database;
// every destructive call is gated on it.
let verified = false;
let coreApp: ReturnType<typeof createApp>;
let accessToken: string;
let mentraUserId: string;

beforeAll(async () => {
  // This suite's keys and storage directory were set when the file loaded; a suite before it may have
  // cached its own.
  resetCoreKeyCaches();
  resetReportStorage();
  await connectMongo(databaseUrl);
  assertConnectedTo(databaseUrl, ReportModel.db.name);
  verified = true;
  await Promise.all([
    ReportModel.syncIndexes(),
    ReportAssetModel.syncIndexes(),
    UserModel.syncIndexes(),
    RefreshTokenModel.syncIndexes(),
    SeenJtiModel.syncIndexes(),
    RevokedJtiModel.syncIndexes(),
  ]);
  coreApp = createApp({ readinessChecks: [mongoReadinessCheck] });

  const res = await exchange(mintSupabaseJwt("reports-user-1"));
  expect(res.status).toBe(200);
  const body = (await res.json()) as { access_token: string };
  accessToken = body.access_token;
  mentraUserId = decodeJwtPayload(accessToken).sub as string;
});

afterAll(async () => {
  if (verified && ReportModel.db.readyState === 1) {
    assertConnectedTo(databaseUrl, ReportModel.db.name);
    await ReportModel.db.dropDatabase();
  }
  await disconnectMongo();
  await rm(STORAGE_DIR, { recursive: true, force: true });
  resetCoreKeyCaches();
  resetReportStorage();
});

beforeEach(async () => {
  assertConnectedTo(databaseUrl, ReportModel.db.name);
  await Promise.all([
    ReportModel.deleteMany({}),
    ReportAssetModel.deleteMany({}),
  ]);
});

describe("reports artifact asset store", () => {
  test("stores screenshot payloads in blob storage, keeping the report metadata-only", async () => {
    const reportId = await submitBugReport();
    const imageA = crypto.randomBytes(2048);
    const imageB = crypto.randomBytes(4096);

    const form = new FormData();
    form.append("type", "screenshot");
    form.append("source", "phone");
    form.append("files", new File([imageA], "one.jpg", { type: "image/jpeg" }));
    form.append("files", new File([imageB], "two.png", { type: "image/png" }));

    const res = await postArtifacts(reportId, form);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ stored: 2 });

    // The stored document embeds metadata only — no payload fields at all.
    const doc = await ReportModel.collection.findOne({ reportId });
    const artifacts = (doc?.artifacts ?? []) as Array<Record<string, unknown>>;
    expect(artifacts).toHaveLength(2);
    for (const artifact of artifacts) {
      expect(artifact.type).toBe("screenshot");
      expect(artifact.source).toBe("phone");
      expect(typeof artifact.artifactId).toBe("string");
      expect("dataBase64" in artifact).toBe(false);
      expect("data" in artifact).toBe(false);
    }

    // Each artifact has an asset row and the blob round-trips byte-for-byte.
    const storage = createStorageService();
    for (const [bytes, name, contentType] of [
      [imageA, "one.jpg", "image/jpeg"],
      [imageB, "two.png", "image/png"],
    ] as const) {
      const artifact = artifacts.find((a) => a.filename === name);
      expect(artifact?.contentType).toBe(contentType);
      expect(artifact?.sizeBytes).toBe(bytes.byteLength);

      const asset = await ReportAssetModel.findOne({
        artifactId: artifact?.artifactId,
      }).lean();
      expect(asset?.reportId).toBe(reportId);
      expect(asset?.mentraUserId).toBe(mentraUserId);
      expect(asset?.fileName).toBe(name);
      expect(asset?.contentType).toBe(contentType);
      expect(asset?.sizeBytes).toBe(bytes.byteLength);
      expect(asset?.sha256).toBe(sha256Hex(bytes));
      expect(asset?.storageKey).toStartWith(`reports/${reportId}/`);

      const stored = await storage.getObject(asset!.storageKey);
      expect(Buffer.from(stored).equals(bytes)).toBe(true);
    }
  });

  test("stores log bundles in blob storage and round-trips the entries", async () => {
    const reportId = await submitBugReport();
    const entries = [
      { timestamp: 1700000000001, level: "info", message: "glasses connected" },
      { timestamp: 1700000000002, level: "error", message: "ota failed", source: "asg" },
    ];

    const res = await coreApp.fetch(
      new Request(`${REPORTS_PATH}/${reportId}/artifacts`, {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ type: "logs", source: "glasses", entries }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ stored: 1 });

    const doc = await ReportModel.collection.findOne({ reportId });
    const artifacts = (doc?.artifacts ?? []) as Array<Record<string, unknown>>;
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0].type).toBe("logs");
    expect(artifacts[0].source).toBe("glasses");
    expect(artifacts[0].contentType).toBe("application/json");
    expect("data" in artifacts[0]).toBe(false);
    expect("dataBase64" in artifacts[0]).toBe(false);

    const asset = await ReportAssetModel.findOne({
      artifactId: artifacts[0].artifactId,
    }).lean();
    expect(asset?.contentType).toBe("application/json");

    const stored = await createStorageService().getObject(asset!.storageKey);
    expect(JSON.parse(Buffer.from(stored).toString("utf8"))).toEqual({ entries });

    const complete = await coreApp.fetch(
      new Request(`${REPORTS_PATH}/${reportId}/complete`, {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(complete.status).toBe(200);
    expect(await complete.json()).toEqual({ status: "ready" });
  });

  test("stores reports and log lines without credentials", async () => {
    const submitted = await coreApp.fetch(new Request(REPORTS_PATH, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "bug",
        trigger: { type: "manual", source: "test", reason: "user_submitted" },
        report: { actualBehavior: `It failed with ${accessToken}`, expectedBehavior: "It works", userSeverity: 3 },
        context: { app: { version: "1.2.3" }, runtime: { core: { core_token: accessToken, connected: true } } },
      }),
    }));
    expect(submitted.status).toBe(200);
    const { reportId } = (await submitted.json()) as { reportId: string };
    const uploaded = await coreApp.fetch(new Request(`${REPORTS_PATH}/${reportId}/artifacts`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ type: "logs", source: "phone", entries: [{ timestamp: 1, level: "info", message: `sent ${accessToken} ok` }] }),
    }));
    expect(uploaded.status).toBe(200);

    const row = await ReportModel.findOne({ reportId }).lean();
    expect(JSON.stringify(row)).not.toContain(accessToken);
    expect(row?.context).toEqual({ app: { version: "1.2.3" }, runtime: { core: { core_token: "[REDACTED]", connected: true } } });
    const asset = await ReportAssetModel.findOne({ reportId }).lean();
    const stored = await createStorageService().getObject(asset!.storageKey);
    expect(JSON.parse(Buffer.from(stored).toString("utf8")).entries[0].message).toBe("sent [REDACTED] ok");
  });

  test("returns 404 for an unknown report without storing anything", async () => {
    const form = new FormData();
    form.append("files", new File([crypto.randomBytes(16)], "s.jpg", { type: "image/jpeg" }));

    const res = await postArtifacts("rep_does_not_exist", form);
    expect(res.status).toBe(404);
    expect(await ReportAssetModel.countDocuments({})).toBe(0);
  });

  test("retrieves ordered report assets using an available sort index", async () => {
    const reportId = await submitBugReport();
    const form = new FormData();
    form.append("files", new File([new Uint8Array([1])], "one.png", { type: "image/png" }));
    form.append("files", new File([new Uint8Array([2])], "two.png", { type: "image/png" }));
    expect((await postArtifacts(reportId, form)).status).toBe(200);
    // Force a known order that differs from insertion order. The explicit hint
    // reproduces Cosmos's requirement: ordinary Mongo otherwise permits an
    // unindexed sort and would miss this deployment failure.
    await ReportAssetModel.collection.updateOne({ reportId, fileName: "one.png" }, { $set: { createdAt: new Date(2000) } });
    await ReportAssetModel.collection.updateOne({ reportId, fileName: "two.png" }, { $set: { createdAt: new Date(1000) } });
    const indexed = await ReportAssetModel.find({ reportId }).sort({ createdAt: 1 }).hint({ createdAt: 1 }).lean();
    expect(indexed.map(asset => asset.fileName)).toEqual(["two.png", "one.png"]);
    const detail = await getReport(reportId);
    expect(detail?.assets.map(asset => asset.artifactId)).toEqual(indexed.map(asset => asset.artifactId));
  });
});

describe("reports upload limits", () => {
  test("rejects an artifact over the per-file limit before storing anything", async () => {
    const reportId = await submitBugReport();
    const oversized = new Uint8Array(MAX_ATTACHMENT_BYTES + 1);

    const form = new FormData();
    form.append("files", new File([oversized], "huge.jpg", { type: "image/jpeg" }));

    const res = await postArtifacts(reportId, form);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; error_description: string };
    expect(body.error).toBe("invalid_request");
    expect(body.error_description).toContain("exceeds");

    const doc = await ReportModel.collection.findOne({ reportId });
    expect(doc?.artifacts ?? []).toHaveLength(0);
    expect(await ReportAssetModel.countDocuments({})).toBe(0);
  });

  test("rejects more artifact files than the per-request cap", async () => {
    const reportId = await submitBugReport();

    const form = new FormData();
    for (let i = 0; i < MAX_ATTACHMENT_FILES + 1; i++) {
      form.append("files", new File([crypto.randomBytes(8)], `s${i}.jpg`, { type: "image/jpeg" }));
    }

    const res = await postArtifacts(reportId, form);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; error_description: string };
    expect(body.error).toBe("invalid_request");
    expect(body.error_description).toContain("too many artifact files");
    expect(await ReportAssetModel.countDocuments({})).toBe(0);
  });

  test("caps the raw request body at the router-wide limit", async () => {
    const reportId = await submitBugReport();
    // One byte over the router cap, sent as an opaque multipart body so the
    // limit has to trip while the stream is being read.
    const body = new Uint8Array(MAX_REQUEST_BODY_BYTES + 1);

    const res = await coreApp.fetch(
      new Request(`${REPORTS_PATH}/${reportId}/artifacts`, {
        method: "POST",
        headers: {
          ...authHeaders(),
          "content-type": "multipart/form-data; boundary=deadbeef",
        },
        body,
      }),
    );
    expect(res.status).toBe(413);
    const parsed = (await res.json()) as { error: string; error_description: string };
    expect(parsed.error).toBe("invalid_request");
    expect(parsed.error_description).toContain("exceeds");
    expect(await ReportAssetModel.countDocuments({})).toBe(0);
  });
});

describe("report MP4 video artifacts", () => {
  test("appends a genuine H264 MP4 to an existing ready report as a host video, preserving the report", async () => {
    const reportId = await submitBugReport();
    const logs = await coreApp.fetch(
      new Request(`${REPORTS_PATH}/${reportId}/artifacts`, {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({
          type: "logs",
          source: "glasses",
          entries: [{ timestamp: 1700000000001, level: "info", message: "before video" }],
        }),
      }),
    );
    expect(logs.status).toBe(200);
    expect((await completeReport(reportId)).status).toBe(200);
    const before = await ReportModel.collection.findOne({ reportId });
    expect(before?.status).toBe("ready");

    const video = await readFile(H264_FIXTURE);
    const res = await postArtifacts(
      reportId,
      videoForm("host", new File([video], "recording.mp4", { type: "video/mp4" })),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ stored: 1 });

    // The report narrative, context, status and original logs are untouched.
    const after = await ReportModel.collection.findOne({ reportId });
    expect(after?.status).toBe("ready");
    expect(after?.context).toEqual(before?.context);
    expect(after?.report).toEqual(before?.report);
    const artifacts = (after?.artifacts ?? []) as Array<Record<string, unknown>>;
    expect(artifacts).toHaveLength(2);
    expect(artifacts[0]).toEqual((before?.artifacts as Array<Record<string, unknown>>)[0]);
    expect(artifacts[1]).toMatchObject({
      type: "video",
      source: "host",
      filename: "recording.mp4",
      contentType: "video/mp4",
      sizeBytes: video.byteLength,
    });

    const asset = await ReportAssetModel.findOne({ artifactId: artifacts[1].artifactId }).lean();
    expect(asset?.contentType).toBe("video/mp4");
    expect(asset?.sizeBytes).toBe(video.byteLength);
    expect(asset?.sha256).toBe(sha256Hex(video));
    const stored = await createStorageService().getObject(asset!.storageKey);
    expect(Buffer.from(stored).equals(video)).toBe(true);

    const detail = await getReport(reportId);
    expect(detail?.report.artifacts[1]).toMatchObject({ type: "video", source: "host", contentType: "video/mp4" });
  });

  test("admits a transport-sized video body above the screenshot limit", async () => {
    const reportId = await submitBugReport();
    // Size boundary only: these bytes are not decodable video.
    const body = isoHeaderedBytes(16_638_399);
    const res = await postArtifacts(reportId, videoForm("host", new File([body], "large.mp4", { type: "video/mp4" })));
    expect(res.status).toBe(200);

    const doc = await ReportModel.collection.findOne({ reportId });
    const artifact = ((doc?.artifacts ?? []) as Array<Record<string, unknown>>)[0];
    expect(artifact).toMatchObject({ type: "video", sizeBytes: body.byteLength });
    const asset = await ReportAssetModel.findOne({ artifactId: artifact.artifactId }).lean();
    expect(asset?.sha256).toBe(sha256Hex(body));
  });

  test("requires the report owner's authentication and an existing report", async () => {
    const reportId = await submitBugReport();
    const upload = async () =>
      videoForm("host", new File([await readFile(H264_FIXTURE)], "clip.mp4", { type: "video/mp4" }));

    // The user auth middleware reports missing or invalid credentials as
    // OAuth 400s, before the upload is read.
    const anonymous = await coreApp.fetch(
      new Request(`${REPORTS_PATH}/${reportId}/artifacts`, { method: "POST", body: await upload() }),
    );
    expect(anonymous.status).toBe(400);
    expect(((await anonymous.json()) as { error: string }).error).toBe("invalid_request");
    const forged = await coreApp.fetch(
      new Request(`${REPORTS_PATH}/${reportId}/artifacts`, {
        method: "POST",
        headers: { authorization: "Bearer not-a-real-token" },
        body: await upload(),
      }),
    );
    expect(forged.status).toBe(400);
    expect(((await forged.json()) as { error: string }).error).toBe("invalid_grant");

    const other = await exchange(mintSupabaseJwt("reports-user-2"));
    expect(other.status).toBe(200);
    const otherToken = ((await other.json()) as { access_token: string }).access_token;
    const foreign = await coreApp.fetch(
      new Request(`${REPORTS_PATH}/${reportId}/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${otherToken}` },
        body: await upload(),
      }),
    );
    expect(foreign.status).toBe(404);

    expect((await postArtifacts("rep_does_not_exist", await upload())).status).toBe(404);

    const doc = await ReportModel.collection.findOne({ reportId });
    expect(doc?.artifacts ?? []).toHaveLength(0);
    expect(await ReportAssetModel.countDocuments({})).toBe(0);
  });

  test("rejects unsupported video declarations and sizes before storing anything", async () => {
    const reportId = await submitBugReport();
    const fixture = await readFile(H264_FIXTURE);
    const mp4 = (bytes: Uint8Array | string, name = "clip.mp4") => new File([bytes], name, { type: "video/mp4" });
    const typed = (type: string, file: File) => {
      const form = new FormData();
      form.append("type", type);
      form.append("files", file);
      return form;
    };
    const cases: Array<[FormData, string]> = [
      [videoForm("host", new File([fixture], "clip.png", { type: "image/png" })), "must be declared video/mp4"],
      [videoForm("host", new File([fixture], "clip.mov", { type: "video/quicktime" })), "must be declared video/mp4"],
      [videoForm(null, mp4(fixture)), "source label"],
      [videoForm("../host", mp4(fixture)), "source label"],
      [videoForm("host", mp4(isoHeaderedBytes(MAX_VIDEO_ATTACHMENT_BYTES + 1))), "exceeds"],
      [videoForm("host", mp4("<script>alert(1)</script>")), "no MP4 file header"],
      [videoForm("host", mp4(new Uint8Array(0))), "no MP4 file header"],
      // A video never falls back to the screenshot contract.
      [typed("screenshot", mp4(fixture)), "upload it with type=video"],
      [(() => { const form = new FormData(); form.append("files", mp4(fixture)); return form; })(), "upload it with type=video"],
      // Screenshots keep their own 10 MiB limit whatever the bytes are.
      [typed("screenshot", new File([isoHeaderedBytes(MAX_ATTACHMENT_BYTES + 1)], "big.png", { type: "image/png" })), "exceeds"],
      [typed("recording", mp4(fixture)), "unsupported multipart artifact type"],
    ];
    for (const [form, message] of cases) {
      const res = await postArtifacts(reportId, form);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; error_description: string };
      expect(body.error).toBe("invalid_request");
      expect(body.error_description).toContain(message);
    }
    const doc = await ReportModel.collection.findOne({ reportId });
    expect(doc?.artifacts ?? []).toHaveLength(0);
    expect(await ReportAssetModel.countDocuments({})).toBe(0);
  });

  test("rejects a whole multipart video batch before storing any of it", async () => {
    const reportId = await submitBugReport();
    const prior = await uploadScreenshot(reportId);

    const res = await postArtifacts(reportId, videoForm(
      "host",
      new File([await readFile(H264_FIXTURE)], "ok.mp4", { type: "video/mp4" }),
      new File([crypto.randomBytes(64)], "fake.mp4", { type: "video/mp4" }),
    ));
    expect(res.status).toBe(400);

    await expectOnlyArtifact(reportId, prior);
  });

  for (const [stage, inject] of [
    ["blob storage", failSecondPutObject],
    ["report metadata append", failNextArtifactAppend],
  ] as const) {
    test(`a failed ${stage} rolls back the videos and preserves prior artifacts`, async () => {
      const reportId = await submitBugReport();
      const prior = await uploadScreenshot(reportId);

      const form = videoForm(
        "host",
        new File([await readFile(H264_FIXTURE)], "one.mp4", { type: "video/mp4" }),
        new File([isoHeaderedBytes(8192)], "two.mp4", { type: "video/mp4" }),
      );
      const restore = inject();
      const res = await postArtifacts(reportId, form).finally(restore);
      expect(res.status).toBe(500);

      await expectOnlyArtifact(reportId, prior);
    });
  }
});

describe("report idempotency keys", () => {
  const INCIDENT_KEY = "ML395018B-dump-0000002a-1f2e3d4c";
  const crashReport = (incidentKey?: string) => ({
    kind: "automatic",
    ...(incidentKey !== undefined ? { incidentKey } : {}),
    trigger: { type: "automatic", source: "glasses_firmware_crash", reason: "bes_crash" },
    report: { actualBehavior: "BES crashed", systemPriority: "critical" },
    context: { glasses: { model: "Mentra Live" } },
  });
  const crashEntries = [
    { timestamp: 1760000000000, level: "error", message: "[CRASH-CONTEXT] v=2 seq=42", source: "BES_CRASH" },
    { timestamp: 1760000000001, level: "info", message: "trace line", source: "BES" },
  ];
  const submit = (body: unknown, token = accessToken) => coreApp.fetch(new Request(REPORTS_PATH, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  const uploadLogs = (reportId: string, body: unknown) => coreApp.fetch(new Request(`${REPORTS_PATH}/${reportId}/artifacts`, {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify(body),
  }));

  test("returns the existing report for a repeated incident key without creating another", async () => {
    const first = await submit(crashReport(INCIDENT_KEY));
    expect(first.status).toBe(200);
    const created = await first.json() as { reportId: string; status: string };
    expect(created).toEqual({ reportId: incidentReportId(mentraUserId, INCIDENT_KEY), status: "collecting" });
    // The same ULID alphabet as keyless reports, so tools that resolve full report ids accept it.
    expect(created.reportId).toMatch(/^rep_[0-9A-HJKMNP-TV-Z]{26}$/);

    const second = await submit(crashReport(INCIDENT_KEY));
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ reportId: created.reportId, status: "collecting", deduplicated: true });
    expect(await ReportModel.countDocuments({})).toBe(1);
    expect((await ReportModel.collection.findOne({ reportId: created.reportId }))?.incidentKey).toBe(INCIDENT_KEY);

    // The existing report's current status is returned, whatever the resubmitted kind.
    expect((await completeReport(created.reportId)).status).toBe(200);
    const third = await submit(crashReport(INCIDENT_KEY));
    expect(await third.json()).toEqual({ reportId: created.reportId, status: "ready", deduplicated: true });
    expect(await ReportModel.countDocuments({})).toBe(1);
  });

  test("bug reports accept incident keys and deduplicate without changing keyless behavior", async () => {
    const keyedBug = {
      kind: "bug",
      incidentKey: "manual-bug-1",
      trigger: {type: "manual", source: "feedback_screen", reason: "manual_bug_report"},
      report: {actualBehavior: "The app stopped"},
      context: {},
    };
    const first = await submit(keyedBug);
    expect(first.status).toBe(200);
    const created = await first.json() as {reportId: string; status: string};
    const repeated = await submit(keyedBug);
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual({...created, deduplicated: true});

    const keyless = await submit({...keyedBug, incidentKey: undefined});
    expect(keyless.status).toBe(200);
    expect(((await keyless.json()) as {reportId: string}).reportId).not.toBe(created.reportId);
    expect(await ReportModel.countDocuments({})).toBe(2);
  });

  test("feedback is not idempotent by incident key and is rejected with one", async () => {
    const res = await submit({ kind: "feedback", incidentKey: INCIDENT_KEY, feedback: "note", context: {} });
    expect(res.status).toBe(400);
    expect(await ReportModel.countDocuments({})).toBe(0);
  });

  test("concurrent submissions with one incident key converge on a single report", async () => {
    const responses = await Promise.all(Array.from({ length: 8 }, () => submit(crashReport(INCIDENT_KEY))));
    const bodies = await Promise.all(responses.map(async res => {
      expect(res.status).toBe(200);
      return await res.json() as { reportId: string; status: string; deduplicated?: true };
    }));
    expect(new Set(bodies.map(body => body.reportId)).size).toBe(1);
    expect(bodies.filter(body => body.deduplicated === undefined)).toHaveLength(1);
    expect(bodies.filter(body => body.deduplicated === true)).toHaveLength(7);
    expect(await ReportModel.countDocuments({})).toBe(1);
  });

  test("submissions without an incident key keep creating distinct reports with no key stored", async () => {
    const bodies = [];
    for (let i = 0; i < 2; i++) {
      const res = await submit(crashReport());
      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["reportId", "status"]);
      bodies.push(body);
    }
    expect(bodies[0]!.reportId).not.toBe(bodies[1]!.reportId);
    const docs = await ReportModel.collection.find({}).toArray();
    expect(docs).toHaveLength(2);
    for (const doc of docs) expect("incidentKey" in doc).toBe(false);
  });

  test("the same incident key from another user creates a separate report", async () => {
    const other = await exchange(mintSupabaseJwt("reports-user-2"));
    const otherToken = ((await other.json()) as { access_token: string }).access_token;
    const mine = await (await submit(crashReport(INCIDENT_KEY))).json() as { reportId: string };
    const theirs = await (await submit(crashReport(INCIDENT_KEY), otherToken)).json() as { reportId: string; deduplicated?: true };
    expect(theirs.reportId).not.toBe(mine.reportId);
    expect(theirs.deduplicated).toBeUndefined();
    expect(await ReportModel.countDocuments({ incidentKey: INCIDENT_KEY })).toBe(2);
  });

  test("rejects malformed incident keys", async () => {
    for (const incidentKey of ["", "has space", "slash/key", "x".repeat(129), 42]) {
      expect((await submit({ ...crashReport(), incidentKey })).status).toBe(400);
    }
    expect(await ReportModel.countDocuments({})).toBe(0);
  });

  test("a log upload repeated with the same retry key and bytes is stored once", async () => {
    const { reportId } = await (await submit(crashReport(INCIDENT_KEY))).json() as { reportId: string };
    const body = { type: "logs", source: "glasses_firmware", entries: crashEntries, retryKey: "glasses_firmware:full" };
    const first = await uploadLogs(reportId, body);
    expect(first.status).toBe(200);
    const receipt = await first.json() as { stored: number; receipt: { artifactId: string; sha256: string; sizeBytes: number } };
    expect(receipt).toMatchObject({ stored: 1, receipt: { artifactId: expect.stringMatching(/^art_/) } });
    const second = await uploadLogs(reportId, body);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(receipt);

    const doc = await ReportModel.collection.findOne({ reportId });
    const artifacts = (doc?.artifacts ?? []) as Array<Record<string, unknown>>;
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({ artifactId: receipt.receipt.artifactId, type: "logs", source: "glasses_firmware" });
    expect(doc?.logCollection?.glasses_firmware).toMatchObject({ state: "received", artifactId: receipt.receipt.artifactId, entryCount: 2 });
    const assets = await ReportAssetModel.find({ reportId }).lean();
    expect(assets).toHaveLength(1);
    const stored = await createStorageService().getObject(assets[0]!.storageKey);
    expect(sha256Hex(stored)).toBe(receipt.receipt.sha256);
    expect(JSON.parse(Buffer.from(stored).toString("utf8"))).toEqual({ entries: crashEntries });
  });

  test("different bytes under an existing retry key return 409 and store nothing new", async () => {
    const { reportId } = await (await submit(crashReport(INCIDENT_KEY))).json() as { reportId: string };
    const body = { type: "logs", source: "glasses_firmware", entries: crashEntries, retryKey: "glasses_firmware:relay" };
    expect((await uploadLogs(reportId, body)).status).toBe(200);
    const conflict = await uploadLogs(reportId, { ...body, entries: [...crashEntries, { timestamp: 2, level: "info", message: "extra" }] });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: "conflict" });
    expect(((await ReportModel.collection.findOne({ reportId }))?.artifacts ?? [])).toHaveLength(1);
    expect(await ReportAssetModel.countDocuments({ reportId })).toBe(1);
  });

  test("a keyed retry answers a concurrent winner only after its majority commit", async () => {
    // The winner's row is visible to local reads while its majority acknowledgement is pending.
    await ReportModel.collection.insertOne({ reportId: incidentReportId(mentraUserId, INCIDENT_KEY), mentraUserId, kind: "automatic",
      incidentKey: INCIDENT_KEY, status: "collecting", artifacts: [], context: {}, createdAt: new Date() });
    let committed = false;
    const fake = hideUncommittedRows(ReportModel, "incidentKey", () => committed);
    try {
      setTimeout(() => { committed = true; }, 300);
      const res = await submit(crashReport(INCIDENT_KEY));
      expect(committed).toBe(true);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ reportId: incidentReportId(mentraUserId, INCIDENT_KEY), status: "collecting", deduplicated: true });
      expect(fake.reads.length).toBeGreaterThan(1);
      expect(fake.reads.every(read => read.level === "majority" && read.mode === "primary")).toBe(true);
    } finally { fake.restore(); }
    expect(await ReportModel.countDocuments({})).toBe(1);
  });

  test("a keyed retry returns 503, not the winner, when the winner never commits within the bound", async () => {
    await ReportModel.collection.insertOne({ reportId: incidentReportId(mentraUserId, INCIDENT_KEY), mentraUserId, kind: "automatic",
      incidentKey: INCIDENT_KEY, status: "collecting", artifacts: [], context: {}, createdAt: new Date() });
    const fake = hideUncommittedRows(ReportModel, "incidentKey", () => false);
    const savedTimeout = committedReadWait.timeoutMs;
    committedReadWait.timeoutMs = 300;
    try {
      const res = await submit(crashReport(INCIDENT_KEY));
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "temporarily_unavailable" });
    } finally {
      committedReadWait.timeoutMs = savedTimeout;
      fake.restore();
    }
    expect(await ReportModel.countDocuments({})).toBe(1);
  });

  test("a keyed upload binds only against a majority-committed reservation", async () => {
    const { reportId } = await (await submit(crashReport(INCIDENT_KEY))).json() as { reportId: string };
    const body = { type: "logs", source: "glasses_firmware", entries: crashEntries, retryKey: "glasses_firmware:full" };
    const never = hideUncommittedRows(ReportAssetModel, "artifactId", () => false);
    const savedTimeout = committedReadWait.timeoutMs;
    committedReadWait.timeoutMs = 300;
    try {
      const pending = await uploadLogs(reportId, body);
      expect(pending.status).toBe(503);
      expect(never.reads.every(read => read.level === "majority" && read.mode === "primary")).toBe(true);
    } finally {
      committedReadWait.timeoutMs = savedTimeout;
      never.restore();
    }
    expect(((await ReportModel.collection.findOne({ reportId }))?.artifacts ?? [])).toHaveLength(0);

    let committed = false;
    const delayed = hideUncommittedRows(ReportAssetModel, "artifactId", () => committed);
    try {
      setTimeout(() => { committed = true; }, 300);
      const res = await uploadLogs(reportId, body);
      expect(committed).toBe(true);
      expect(res.status).toBe(200);
    } finally { delayed.restore(); }
    expect(((await ReportModel.collection.findOne({ reportId }))?.artifacts ?? [])).toHaveLength(1);
  });

  test("a keyed submission returns 503 when the dedup lookup query times out", async () => {
    // serverSelectionTimeoutMS does not bound an in-flight query, so a stalled
    // primary that aborts the operation must surface temporarily_unavailable.
    const fake = timeoutUncommittedRows(ReportModel, "incidentKey");
    try {
      const res = await submit(crashReport(INCIDENT_KEY));
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "temporarily_unavailable" });
      expect(fake.timeouts.length).toBeGreaterThan(0);
      expect(fake.timeouts.every(timeoutMS => typeof timeoutMS === "number" && timeoutMS > 0)).toBe(true);
    } finally { fake.restore(); }
    expect(await ReportModel.countDocuments({})).toBe(0);
  });

  test("a keyed upload returns 503 when the reservation lookup query times out", async () => {
    const { reportId } = await (await submit(crashReport(INCIDENT_KEY))).json() as { reportId: string };
    const body = { type: "logs", source: "glasses_firmware", entries: crashEntries, retryKey: "glasses_firmware:full" };
    const fake = timeoutUncommittedRows(ReportAssetModel, "artifactId");
    try {
      const res = await uploadLogs(reportId, body);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "temporarily_unavailable" });
      expect(fake.timeouts.length).toBeGreaterThan(0);
      expect(fake.timeouts.every(timeoutMS => typeof timeoutMS === "number" && timeoutMS > 0)).toBe(true);
    } finally { fake.restore(); }
    expect(((await ReportModel.collection.findOne({ reportId }))?.artifacts ?? [])).toHaveLength(0);
  });

  test("a keyed submission returns 503 within the bound when the dedup read never answers", async () => {
    const fake = stallRows(ReportModel, "findOne", "incidentKey", "hang");
    const savedTimeout = committedReadWait.timeoutMs;
    committedReadWait.timeoutMs = 300;
    try {
      const started = Date.now();
      const res = await submit(crashReport(INCIDENT_KEY));
      expect(Date.now() - started).toBeLessThan(2000);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "temporarily_unavailable" });
      expect(fake.timeouts.length).toBe(1);
      expect(fake.timeouts[0]).toBeGreaterThan(0);
      expect(fake.timeouts[0]).toBeLessThanOrEqual(300);
    } finally {
      committedReadWait.timeoutMs = savedTimeout;
      fake.restore();
    }
    expect(await ReportModel.countDocuments({})).toBe(0);
  });

  test("a keyed submission returns 503 when the dedup read hits MaxTimeMSExpired", async () => {
    const fake = stallRows(ReportModel, "findOne", "incidentKey", "maxTimeMS");
    try {
      const res = await submit(crashReport(INCIDENT_KEY));
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "temporarily_unavailable" });
    } finally { fake.restore(); }
    expect(await ReportModel.countDocuments({})).toBe(0);
  });

  test("a keyed submission returns 503 within the bound when the majority creation never answers", async () => {
    const fake = stallRows(ReportModel, "create", null, "hang");
    const savedTimeout = committedReadWait.timeoutMs;
    committedReadWait.timeoutMs = 300;
    try {
      const started = Date.now();
      const res = await submit(crashReport(INCIDENT_KEY));
      expect(Date.now() - started).toBeLessThan(2000);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "temporarily_unavailable" });
    } finally {
      committedReadWait.timeoutMs = savedTimeout;
      fake.restore();
    }
  });

  test("a duplicate-key loser returns 503 within the bound when the winner poll read never answers", async () => {
    // The pre-check misses (hidden row), creation collides on the derived reportId, and the poll read then stalls.
    await ReportModel.collection.insertOne({ reportId: incidentReportId(mentraUserId, INCIDENT_KEY), mentraUserId, kind: "automatic",
      incidentKey: INCIDENT_KEY, status: "collecting", artifacts: [], context: {}, createdAt: new Date() });
    let reads = 0;
    const hidden = hideUncommittedRows(ReportModel, "incidentKey", () => false);
    const fake = stallRows(ReportModel, "findOne", "incidentKey", "hang", () => ++reads > 1);
    const savedTimeout = committedReadWait.timeoutMs;
    committedReadWait.timeoutMs = 400;
    try {
      const started = Date.now();
      const res = await submit(crashReport(INCIDENT_KEY));
      expect(Date.now() - started).toBeLessThan(2000);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "temporarily_unavailable" });
    } finally {
      committedReadWait.timeoutMs = savedTimeout;
      fake.restore();
      hidden.restore();
    }
    expect(reads).toBeGreaterThan(1);
  });

  test("a keyed upload returns 503 within the bound when the reservation read never answers", async () => {
    const { reportId } = await (await submit(crashReport(INCIDENT_KEY))).json() as { reportId: string };
    const body = { type: "logs", source: "glasses_firmware", entries: crashEntries, retryKey: "glasses_firmware:full" };
    const fake = stallRows(ReportAssetModel, "findOne", "artifactId", "hang");
    const savedTimeout = committedReadWait.timeoutMs;
    committedReadWait.timeoutMs = 300;
    try {
      const started = Date.now();
      const res = await uploadLogs(reportId, body);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "temporarily_unavailable" });
      expect(fake.timeouts.every(timeoutMS => timeoutMS > 0 && timeoutMS <= 300)).toBe(true);
    } finally {
      committedReadWait.timeoutMs = savedTimeout;
      fake.restore();
    }
    expect(((await ReportModel.collection.findOne({ reportId }))?.artifacts ?? [])).toHaveLength(0);
  });

  test("a keyed upload returns 503 within the bound when the report existence check never answers", async () => {
    const { reportId } = await (await submit(crashReport(INCIDENT_KEY))).json() as { reportId: string };
    const body = { type: "logs", source: "glasses_firmware", entries: crashEntries, retryKey: "glasses_firmware:full" };
    const fake = stallRows(ReportModel, "exists", "reportId", "hang");
    const savedTimeout = committedReadWait.timeoutMs;
    committedReadWait.timeoutMs = 300;
    try {
      const started = Date.now();
      const res = await uploadLogs(reportId, body);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(res.status).toBe(503);
    } finally {
      committedReadWait.timeoutMs = savedTimeout;
      fake.restore();
    }
  });

  test("a keyed upload returns 503 within the bound when the completed-artifact check never answers", async () => {
    const { reportId } = await (await submit(crashReport(INCIDENT_KEY))).json() as { reportId: string };
    const body = { type: "logs", source: "glasses_firmware", entries: crashEntries, retryKey: "glasses_firmware:full" };
    // Only the majority check carries this field; the first plain existence check passes.
    const fake = stallRows(ReportModel, "exists", "artifacts.artifactId", "hang");
    const savedTimeout = committedReadWait.timeoutMs;
    committedReadWait.timeoutMs = 300;
    try {
      const started = Date.now();
      const res = await uploadLogs(reportId, body);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(res.status).toBe(503);
    } finally {
      committedReadWait.timeoutMs = savedTimeout;
      fake.restore();
    }
    expect(((await ReportModel.collection.findOne({ reportId }))?.artifacts ?? [])).toHaveLength(0);
  });

  test("a retry key reused for another source returns 409 without a second artifact or receipt", async () => {
    const { reportId } = await (await submit(crashReport(INCIDENT_KEY))).json() as { reportId: string };
    const body = { type: "logs", source: "glasses_firmware", entries: crashEntries, retryKey: "shared-key" };
    expect((await uploadLogs(reportId, body)).status).toBe(200);
    const conflict = await uploadLogs(reportId, { ...body, source: "glasses" });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: "conflict" });

    const doc = await ReportModel.collection.findOne({ reportId });
    expect(((doc?.artifacts ?? []) as Array<{ source: string }>).map(artifact => artifact.source)).toEqual(["glasses_firmware"]);
    expect(doc?.logCollection?.glasses_firmware?.state).toBe("received");
    expect(doc?.logCollection?.glasses?.state).toBe("requested");
    expect(await ReportAssetModel.countDocuments({ reportId })).toBe(1);
    expect((await uploadLogs(reportId, body)).status).toBe(200);
  });

  test("concurrent reuse of one retry key from two sources lets exactly one source win", async () => {
    const { reportId } = await (await submit(crashReport(INCIDENT_KEY))).json() as { reportId: string };
    const body = { type: "logs", entries: crashEntries, retryKey: "shared-key" };
    const responses = await Promise.all(["glasses_firmware", "glasses"].map(source => uploadLogs(reportId, { ...body, source })));
    expect(responses.map(res => res.status).sort()).toEqual([200, 409]);
    const winner = responses[0]!.status === 200 ? "glasses_firmware" : "glasses";
    const loser = winner === "glasses" ? "glasses_firmware" : "glasses";

    const doc = await ReportModel.collection.findOne({ reportId });
    expect(((doc?.artifacts ?? []) as Array<{ source: string }>).map(artifact => artifact.source)).toEqual([winner]);
    expect(doc?.logCollection?.[winner]?.state).toBe("received");
    expect(doc?.logCollection?.[loser]?.state).toBe("requested");
    expect(await ReportAssetModel.countDocuments({ reportId })).toBe(1);
  });

  test("log uploads without a retry key keep storing a new artifact each time", async () => {
    const { reportId } = await (await submit(crashReport(INCIDENT_KEY))).json() as { reportId: string };
    const body = { type: "logs", source: "glasses_firmware", entries: crashEntries };
    for (let i = 0; i < 2; i++) {
      const res = await uploadLogs(reportId, body);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ stored: 1 });
    }
    expect(((await ReportModel.collection.findOne({ reportId }))?.artifacts ?? [])).toHaveLength(2);
    expect(await ReportAssetModel.countDocuments({ reportId })).toBe(2);
    expect((await uploadLogs(reportId, { ...body, retryKey: "bad key" })).status).toBe(400);
  });
});

describe("report Slack notifications", () => {
  const SLACK_POST_MESSAGE_URL = "https://slack.com/api/chat.postMessage";
  const realFetch = globalThis.fetch;
  const routingKeys = ["CLOUD_REPORTS_SLACK_BOT_TOKEN", "CLOUD_REPORTS_SLACK_CHANNEL_ID",
    "CLOUD_REPORTS_SLACK_CHANNEL_ID_AUTOMATIC", "CLOUD_REPORTS_SLACK_CHANNEL_ID_INTERNAL", "CLOUD_REPORTS_SLACK_CHANNEL_ID_TESTING", "CLOUD_CORE_ADMIN_EMAILS", "CLOUD_CORE_ADMIN_EMAIL_DOMAINS",
    "SUPABASE_SERVICE_ROLE_KEY"] as const;
  const savedRoutingEnv = Object.fromEntries(routingKeys.map(key => [key, process.env[key]]));
  let directoryEmail: string | null;
  let slackCalls: Array<{ url: string; payload: { channel: string; text: string; blocks: unknown[] } }>;
  // Resolves when the mocked bot receives its first POST. The service
  // notifies fire-and-forget after an async account-email lookup, so the
  // response can return before the bot call starts.
  let delivered: Promise<void>;

  // The in-process app is invoked via coreApp.fetch (a plain handler call),
  // so replacing globalThis.fetch intercepts only the notifier's outbound
  // bot POST and the mocked account-directory lookup.
  beforeEach(() => {
    for (const key of routingKeys) delete process.env[key];
    directoryEmail = null;
    process.env.CLOUD_REPORTS_SLACK_BOT_TOKEN = "xoxb-test-reports-bot";
    process.env.CLOUD_REPORTS_SLACK_CHANNEL_ID = "C_MAIN";
    slackCalls = [];
    let markDelivered!: () => void;
    delivered = new Promise((resolve) => {
      markDelivered = resolve;
    });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === "testproj.supabase.co") {
        const identity = { id: "reports-user-1", email: directoryEmail };
        if (url.pathname === "/auth/v1/admin/users/reports-user-1") {
          return directoryEmail ? Response.json(identity) : new Response(null, { status: 404 });
        }
        if (url.pathname === "/auth/v1/admin/users") {
          return Response.json({ users: directoryEmail ? [identity] : [] });
        }
      }
      if (url.href !== SLACK_POST_MESSAGE_URL) throw new Error("Unexpected notification test destination");
      slackCalls.push({
        url: String(input),
        payload: JSON.parse(String(init?.body)) as { channel: string; text: string; blocks: unknown[] },
      });
      markDelivered();
      return Response.json({ ok: true, ts: "1.2" });
    }) as typeof fetch;
  });

  afterEach(() => {
    for (const key of routingKeys) {
      const value = savedRoutingEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    globalThis.fetch = realFetch;
  });

  test("notifies Slack when feedback is submitted", async () => {
    const res = await coreApp.fetch(
      new Request(REPORTS_PATH, {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({
          kind: "feedback",
          feedback: { type: "feature", message: "please add a dark mode" },
          context: {},
        }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { reportId: string; status: string };
    expect(body.status).toBe("ready");

    // Wait for the bot POST itself, before afterEach clears the bot env.
    await delivered;
    expect(slackCalls).toHaveLength(1);
    expect(slackCalls[0].url).toBe(SLACK_POST_MESSAGE_URL);
    expect(slackCalls[0].payload.channel).toBe("C_MAIN");
    expect(slackCalls[0].payload.text).toContain("feedback");
    expect(slackCalls[0].payload.text).toContain(body.reportId);
    expect(slackCalls[0].payload.text).toContain(mentraUserId);
    expect(JSON.stringify(slackCalls[0].payload.blocks)).toContain("please add a dark mode");
  });

  test("notifies once with the artifact count when a bug report completes", async () => {
    const reportId = await submitBugReport();
    expect(slackCalls).toHaveLength(0);

    const form = new FormData();
    form.append("type", "screenshot");
    form.append("source", "phone");
    form.append("files", new File([crypto.randomBytes(64)], "a.jpg", { type: "image/jpeg" }));
    form.append("files", new File([crypto.randomBytes(64)], "b.jpg", { type: "image/jpeg" }));
    expect((await postArtifacts(reportId, form)).status).toBe(200);
    expect(slackCalls).toHaveLength(0);

    const complete = await completeReport(reportId);
    expect(complete.status).toBe(200);
    await delivered;
    expect(slackCalls).toHaveLength(1);
    expect(slackCalls[0].payload.text).toContain("bug");
    expect(slackCalls[0].payload.text).toContain(reportId);
    expect(slackCalls[0].payload.text).toContain("Artifacts: 2");
    const blocksJson = JSON.stringify(slackCalls[0].payload.blocks);
    expect(blocksJson).toContain("manual_bug_report");
    expect(blocksJson).toContain("the app crashed");

    // Repeated /complete calls keep the API response but stay silent.
    const again = await completeReport(reportId);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ status: "ready" });
    expect(slackCalls).toHaveLength(1);
  });

  for (const scenario of [
    { kind: "bug", email: "customer@example.test", source: "feedback_screen", category: "bug", channel: "main" },
    { kind: "feedback", email: "customer@example.test", source: "feedback_screen", category: "feedback", channel: "main" },
    { kind: "bug", email: "admin@personal.test", source: "feedback_screen", category: "internal", channel: "internal" },
    { kind: "bug", email: "admin+test@personal.test", source: "feedback_screen", category: "internal", channel: "internal" },
    { kind: "feedback", email: "team@mentra.glass", source: "feedback_screen", category: "internal", channel: "internal" },
    { kind: "automatic", email: "team@mentra.glass", source: "watchdog", category: "automatic", channel: "automatic" },
    { kind: "automatic", email: "admin+test@personal.test", source: "watchdog", category: "automatic", channel: "automatic" },
    { kind: "automatic", email: "team@mentra.glass", source: "mentra_automated_testing", category: "testing", channel: "testing" },
    { kind: "automatic", email: "admin+test@personal.test", source: "mentra_automated_testing", category: "testing", channel: "testing" },
    { kind: "bug", email: "customer@example.test", source: "mentra_automated_testing", category: "testing", channel: "testing" },
  ] as const) {
    test(`routes submitted ${scenario.kind} / ${scenario.email} / ${scenario.source} to the same category as the dashboard`, async () => {
      process.env.SUPABASE_SERVICE_ROLE_KEY = "mock-service-role-key";
      process.env.CLOUD_CORE_ADMIN_EMAILS = "admin@personal.test";
      process.env.CLOUD_CORE_ADMIN_EMAIL_DOMAINS = "mentra.glass";
      for (const category of ["internal", "automatic", "testing"]) {
        process.env[`CLOUD_REPORTS_SLACK_CHANNEL_ID_${category.toUpperCase()}`] = `C_${category.toUpperCase()}`;
      }
      directoryEmail = scenario.email;
      const payload = scenario.kind === "feedback"
        ? { kind: "feedback", feedback: { message: "category routing", contactEmail: "admin@personal.test" }, context: {} }
        : { kind: scenario.kind, trigger: { type: scenario.kind === "automatic" ? "automatic" : "manual",
            source: scenario.source, reason: "category_routing" },
            report: { actualBehavior: "category routing", contactEmail: "admin@personal.test" }, context: {} };
      const response = await coreApp.fetch(new Request(REPORTS_PATH, { method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" }, body: JSON.stringify(payload) }));
      expect(response.status).toBe(200);
      const { reportId, status } = await response.json() as { reportId: string; status: string };
      if (scenario.kind !== "feedback") {
        expect(status).toBe("collecting");
        expect(slackCalls).toHaveLength(0);
        expect((await completeReport(reportId)).status).toBe(200);
      } else expect(status).toBe("ready");
      await delivered;
      expect(slackCalls).toHaveLength(1);
      expect(slackCalls[0]!.url).toBe(SLACK_POST_MESSAGE_URL);
      expect(slackCalls[0]!.payload.channel).toBe(`C_${scenario.channel.toUpperCase()}`);
      // Exercise the database filters and the notifier against the same trusted directory.
      for (const kind of ["bug", "feedback", "internal", "automatic", "testing"] as const) {
        const ids = (await listReports({ category: kind })).map(report => report.reportId);
        expect(ids.includes(reportId)).toBe(kind === scenario.category);
      }
    });
  }

  test("feedback with an incident key is rejected and sends no notification", async () => {
    const res = await coreApp.fetch(new Request(REPORTS_PATH, {
      method: "POST", headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ kind: "feedback", incidentKey: "feedback-once", feedback: "only once", context: {} }) }));
    expect(res.status).toBe(400);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(slackCalls).toHaveLength(0);
  });

  test("submits successfully with no Slack call when the bot token is unset", async () => {
    delete process.env.CLOUD_REPORTS_SLACK_BOT_TOKEN;

    const res = await coreApp.fetch(
      new Request(REPORTS_PATH, {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ kind: "feedback", feedback: "plain text note", context: {} }),
      }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("ready");
    // The notifier reads the token only after its account lookup. Let it run while the token is still
    // unset: otherwise it reads the next test's token and posts into that test's mocked bot.
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(slackCalls).toHaveLength(0);
  });
});

// === Helpers ===

function authHeaders(): Record<string, string> {
  return { authorization: `Bearer ${accessToken}` };
}

async function submitBugReport(): Promise<string> {
  const res = await coreApp.fetch(
    new Request(REPORTS_PATH, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({
        kind: "bug",
        trigger: { type: "manual", source: "feedback_screen", reason: "manual_bug_report" },
        report: { actualBehavior: "the app crashed" },
        context: { app: { appVersion: "test" } },
      }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { reportId: string; status: string };
  expect(body.status).toBe("collecting");
  return body.reportId;
}

function postArtifacts(reportId: string, form: FormData): Promise<Response> {
  return coreApp.fetch(
    new Request(`${REPORTS_PATH}/${reportId}/artifacts`, {
      method: "POST",
      headers: authHeaders(),
      body: form,
    }),
  );
}

/** A `type=video` multipart upload with an optional declared capture source. */
function videoForm(source: string | null, ...files: File[]): FormData {
  const form = new FormData();
  form.append("type", "video");
  if (source !== null) form.append("source", source);
  for (const file of files) form.append("files", file);
  return form;
}

/**
 * Transport-sized bytes behind an ISO `ftyp` header: an `mdat` box of random
 * data. They pass the upload's header check and exercise size limits and
 * storage only. They are NOT decodable video; use H264_FIXTURE for that.
 */
function isoHeaderedBytes(size: number): Buffer {
  const ftyp = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("ftypisom"),
    Buffer.from([0, 0, 2, 0]),
    Buffer.from("isommp41"),
  ]);
  const mdatSize = size - ftyp.byteLength;
  const mdatHeader = Buffer.alloc(8);
  mdatHeader.writeUInt32BE(mdatSize, 0);
  mdatHeader.write("mdat", 4, "latin1");
  return Buffer.concat([ftyp, mdatHeader, crypto.randomBytes(mdatSize - 8)]);
}

async function uploadScreenshot(reportId: string): Promise<string> {
  const form = new FormData();
  form.append("files", new File([crypto.randomBytes(256)], "prior.jpg", { type: "image/jpeg" }));
  expect((await postArtifacts(reportId, form)).status).toBe(200);
  const doc = await ReportModel.collection.findOne({ reportId });
  return ((doc?.artifacts ?? []) as Array<{ artifactId: string }>)[0].artifactId;
}

/** The report keeps exactly its earlier artifact: no new metadata, asset rows or blobs. */
async function expectOnlyArtifact(reportId: string, artifactId: string): Promise<void> {
  const doc = await ReportModel.collection.findOne({ reportId });
  expect(((doc?.artifacts ?? []) as Array<{ artifactId: string }>).map((a) => a.artifactId)).toEqual([artifactId]);
  const assets = await ReportAssetModel.find({ reportId }).lean();
  expect(assets.map((asset) => asset.artifactId)).toEqual([artifactId]);
  const blobs = await readdir(join(STORAGE_DIR, "reports", reportId));
  expect(blobs).toEqual([artifactId]);
}

/**
 * Simulate rows whose majority acknowledgement is still pending: `findOne`
 * queries filtering on `field` see nothing under majority read concern until
 * `committed()` is true, while local reads see the stored row. Records the read
 * concern and read preference of each such query.
 */
function hideUncommittedRows(model: { findOne: unknown }, field: string, committed: () => boolean) {
  type FakeQuery = {
    exec: () => Promise<unknown>;
    getFilter: () => Record<string, unknown>;
    getOptions: () => { readConcern?: { level?: string }; readPreference?: { mode?: string } };
  };
  const original = model.findOne as (...args: unknown[]) => FakeQuery;
  const reads: Array<{ level?: string; mode?: string }> = [];
  model.findOne = function (this: unknown, ...args: unknown[]) {
    const query = original.apply(this, args);
    if (!(field in query.getFilter())) return query;
    const exec = query.exec.bind(query);
    query.exec = async () => {
      const options = query.getOptions();
      reads.push({ level: options.readConcern?.level, mode: options.readPreference?.mode });
      const row = await exec();
      return options.readConcern?.level === "majority" && !committed() ? null : row;
    };
    return query;
  };
  return { reads, restore: () => { model.findOne = original; } };
}

/**
 * Simulate a primary that stops responding: matching `findOne` queries abort
 * with the driver's operation-timeout error instead of resolving, as they would
 * once their client-side `timeoutMS` deadline is exhausted. Records the deadline
 * each such query carried so the caller can assert the read was actually bounded.
 */
function timeoutUncommittedRows(model: { findOne: unknown }, field: string) {
  type FakeQuery = {
    exec: () => Promise<unknown>;
    getFilter: () => Record<string, unknown>;
    getOptions: () => { timeoutMS?: number };
  };
  const original = model.findOne as (...args: unknown[]) => FakeQuery;
  const timeouts: Array<number | undefined> = [];
  model.findOne = function (this: unknown, ...args: unknown[]) {
    const query = original.apply(this, args);
    if (!(field in query.getFilter())) return query;
    query.exec = async () => {
      timeouts.push(query.getOptions().timeoutMS);
      const error = new Error("operation exceeded time limit") as Error & { name: string };
      error.name = "MongoOperationTimeoutError";
      throw error;
    };
    return query;
  };
  return { timeouts, restore: () => { model.findOne = original; } };
}

/**
 * Make `model[method]` stall: a matching call (filter containing `field`, or any
 * call when `field` is null) either never settles ("hang") or rejects with
 * MongoDB's MaxTimeMSExpired ("maxTimeMS"), as a primary that stops responding
 * would. `when` limits which matching calls stall. Records the `timeoutMS` each
 * stalled query carried so tests can assert the operation itself was bounded.
 */
function stallRows(model: object, method: "findOne" | "exists" | "create", field: string | null,
  mode: "hang" | "maxTimeMS", when: () => boolean = () => true) {
  type FakeQuery = {
    exec: () => Promise<unknown>;
    getFilter: () => Record<string, unknown>;
    getOptions: () => { timeoutMS?: number };
  };
  const target = model as Record<string, (...args: unknown[]) => unknown>;
  const original = target[method];
  const timeouts: number[] = [];
  const stall = (): Promise<never> => {
    if (mode === "hang") return new Promise<never>(() => {});
    return Promise.reject(Object.assign(new Error("operation exceeded time limit"), { code: 50, codeName: "MaxTimeMSExpired" }));
  };
  target[method] = function (this: unknown, ...args: unknown[]) {
    if (method === "create") {
      if (!when()) return original.apply(this, args);
      const options = args[1] as { timeoutMS?: number } | undefined;
      if (typeof options?.timeoutMS === "number") timeouts.push(options.timeoutMS);
      return stall();
    }
    const query = original.apply(this, args) as FakeQuery;
    if (field !== null && !(field in query.getFilter())) return query;
    const exec = query.exec.bind(query);
    query.exec = () => {
      if (!when()) return exec();
      const timeoutMS = query.getOptions().timeoutMS;
      if (typeof timeoutMS === "number") timeouts.push(timeoutMS);
      return stall();
    };
    return query;
  };
  return { timeouts, restore: () => { target[method] = original; } };
}

/** Let the first blob write succeed and fail the second one. */
function failSecondPutObject(): () => void {
  const original = StorageService.prototype.putObject;
  let calls = 0;
  StorageService.prototype.putObject = function (this: StorageService, input) {
    calls += 1;
    if (calls === 2) return Promise.reject(new Error("injected storage failure"));
    return original.call(this, input);
  };
  return () => {
    StorageService.prototype.putObject = original;
  };
}

/** Fail the metadata push after every blob and asset row was written. */
function failNextArtifactAppend(): () => void {
  const original = ReportModel.updateOne;
  let failed = false;
  const patched = function (this: unknown, ...args: unknown[]) {
    const update = args[1];
    if (!failed && update && typeof update === "object" && "$push" in update) {
      failed = true;
      throw new Error("injected metadata append failure");
    }
    return (original as (...params: unknown[]) => unknown).apply(this, args);
  };
  ReportModel.updateOne = patched as unknown as typeof original;
  return () => {
    ReportModel.updateOne = original;
  };
}

function completeReport(reportId: string): Promise<Response> {
  return coreApp.fetch(
    new Request(`${REPORTS_PATH}/${reportId}/complete`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: "{}",
    }),
  );
}

async function exchange(jwt: string): Promise<Response> {
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: jwt,
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
  });
  return coreApp.fetch(
    new Request("http://localhost/api/client/auth/exchange", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    }),
  );
}

/** Mint an HS256 JWT shaped like a Supabase session token. */
function mintSupabaseJwt(sub: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({
      sub,
      iss: `${process.env.SUPABASE_URL}/auth/v1`,
      aud: "authenticated",
      role: "authenticated",
      iat: now,
      exp: now + 3600,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const sig = crypto
    .createHmac("sha256", process.env.SUPABASE_JWT_SECRET!)
    .update(signingInput)
    .digest("base64url");
  return `${signingInput}.${sig}`;
}

function b64url(value: string): string {
  return Buffer.from(value).toString("base64url");
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1] ?? "";
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

function stripPemWrap(pem: string): string {
  return pem
    .replace(/-----BEGIN [A-Z ]+-----/, "")
    .replace(/-----END [A-Z ]+-----/, "")
    .replace(/\s+/g, "");
}
