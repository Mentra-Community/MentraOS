/**
 * Startup migrations that keep early Cloud V2 dev databases compatible with
 * current schemas. These are intentionally narrow and idempotent.
 */

import mongoose, { type Model } from "mongoose";
import { createLogger } from "@mentra/cloud-shared";
import { RefreshTokenModel } from "../models/refresh-token.model";
import { UserModel } from "../models/user.model";
import { BrowserSessionModel } from "../models/browser-session.model";
import { LoginTransactionModel } from "../models/login-transaction.model";
import { AuthRateLimitModel } from "../models/auth-rate-limit.model";
import { SigninIdentityModel } from "../models/signin-identity.model";
import { AccountEmailModel } from "../models/account-email.model";
import { ensureOidcCollections } from "../services/oidc/mongo-adapter";
import { OemModel } from "../models/oem.model";
import {ReportModel} from '../models/report.model';
import {ReportAssetModel, reconcileReportAssetIndexes} from '../models/report-asset.model';
import { AccessCredentialModel } from "../models/access-credential.model";
import { LicenseSeatModel } from "../models/license-seat.model";
import { LicenseModel } from "../models/license.model";
import { WebsiteClientModel } from "../models/website-client.model";
import { MiniappInstallModel } from "../models/miniapp-install.model";
import { McpClientModel } from "../models/mcp-client.model";
import { WorkspaceAssignedPackagesModel } from "../models/workspace-assigned-packages.model";
import { MiniappRegistryArchiveRuleModel, MiniappRegistryEntryModel } from "../models/miniapp-registry.model";
import { WorkspaceAuditCounterModel } from "../models/workspace-audit-counter.model";
import { SEQ_INDEX, WorkspaceAuditEventModel } from "../models/workspace-audit-event.model";
import { WorkspaceInvitationModel } from "../models/workspace-invitation.model";
import { WorkspaceMembershipModel } from "../models/workspace-membership.model";
import { WorkspaceModel } from "../models/workspace.model";
import { LegacyBrowserIdentityModel } from "../models/legacy-browser-identity.model";
import { convertLegacyAdminKeys } from "../services/workspaces/legacy-admin-keys";
import { migrateWorkspaceKeyAccess } from "../services/workspaces/workspace-key-access";

const logger = createLogger("core").child({ component: "startup-migrations" });

const USERS_COLLECTION = "users";
const REFRESH_TOKENS_COLLECTION = "refreshTokens";
const LEGACY_USER_IDENTITY_INDEX = "oemId_1_oemUserId_1";

type DuplicateUserGroup = {
  _id: {
    tenantId: string;
    tenantUserId: string;
  };
  users: Array<{
    _id: mongoose.Types.ObjectId;
    mentraUserId: string;
    createdAt?: Date;
  }>;
  count: number;
};

export async function runStartupMigrations(): Promise<void> {
  await backfillLegacyUserIdentityFields();
  await backfillLegacyRefreshTokenTenant();
  await dropLegacyUserIdentityIndex();
  await dedupeUserIdentityRows();
  await UserModel.createIndexes();
  // Portal sign-in: session and transaction lookups are by unique hash, and
  // rows expire by TTL. Built before serving so a session is never duplicated.
  await BrowserSessionModel.createIndexes();
  await LoginTransactionModel.createIndexes();
  await AuthRateLimitModel.createIndexes();
  // Core's sign-in server: the provider's collections (TTL, grant, uid and
  // account indexes) and each person's sign-in identity.
  await ensureOidcCollections();
  await SigninIdentityModel.createIndexes();
  // Core's copy of each account's email: one row per account (unique), built
  // with its collection before the first lookup writes one.
  await AccountEmailModel.createIndexes();
  // prevTokenHash recovery-lookup index (OS-1703). Idempotent; sparse.
  await RefreshTokenModel.createIndexes();
  await ReportModel.createIndexes();
  await reconcileReportAssetIndexes();
  await ReportAssetModel.createIndexes();
  // Workspaces rely on unique indexes (one active membership per person, one
  // pending invitation per address, unique ids). Build them, and their
  // collections, before serving: a request in the first moments after boot must
  // not create a collection inside a transaction. That includes the membership
  // claim's legacy identities, the change feed's counter and its unique `seq`
  // index, the licenses and their seats (one seat per license and membership),
  // and each workspace's assigned miniapps (one set per workspace). An index the
  // database refuses is logged and does not stop Core: sign-in, incidents and
  // keys keep working.
  await replacePlainSeqIndex();
  // One at a time, as Core builds every model's (connections/mongo.connection.ts).
  for (const model of [
    WorkspaceModel,
    WorkspaceMembershipModel,
    WorkspaceInvitationModel,
    AccessCredentialModel,
    WorkspaceAuditEventModel,
    WorkspaceAuditCounterModel,
    LegacyBrowserIdentityModel,
    LicenseModel,
    LicenseSeatModel,
    WorkspaceAssignedPackagesModel,
    // Miniapp websites: one row per client ID (unique), looked up at every sign-in and refresh.
    WebsiteClientModel,
    // Each person's installed miniapp URLs, one row per person and URL (unique), for the Mentra MCP.
    MiniappInstallModel,
    // AI clients of the Mentra MCP: one row per client ID (unique), read at every sign-in, refresh and call.
    McpClientModel,
  ] as Model<any>[]) {
    try {
      await model.createCollection();
      await model.createIndexes();
    } catch (error) {
      logger.error(
        { collection: model.collection.collectionName, error: (error as Error)?.message },
        "failed to create workspace collection indexes",
      );
    }
  }
  await keepSeqIndexed();
  // The miniapp registry: one entry per URL and one archive rule per kind and value (both unique), built empty
  // with their collections before the first registration. A refused index is logged, as above.
  for (const model of [MiniappRegistryEntryModel, MiniappRegistryArchiveRuleModel] as Model<any>[]) {
    try {
      await model.createCollection();
      await model.createIndexes();
    } catch (error) {
      logger.error(
        { collection: model.collection.collectionName, error: (error as Error)?.message },
        "failed to create miniapp registry collection indexes",
      );
    }
  }
  // Allowlisted admin API keys keep working as operator keys, before any
  // request is served, and hold every operator scope (one converted earlier
  // is widened). A key that fails is logged and retried next start.
  await convertLegacyAdminKeys();
  // Workspace keys made before Read and Write get the access that keeps them doing what they did (a publish-only
  // key is revoked), before any request is served. Operator keys are untouched. A key that fails is logged and
  // retried next start.
  await migrateWorkspaceKeyAccess();
  // A person may belong to several workspaces. The one-workspace guards an earlier release kept in the
  // memberships collection (`_id` "ows:<mentraUserId>") no longer mean anything: remove them. Idempotent; a
  // failure is logged and retried at the next start, and a guard left behind refuses nothing.
  try {
    await removeOneWorkspaceGuards();
  } catch (error) {
    logger.error({ error: (error as Error)?.message }, "failed to remove one-workspace guards");
  }
  await ensureMentraAccountOem();
}

// Mentra's first-party account backend (issue 019) signs subject tokens that
// are verified through the normal OEM path, which needs a `mentra` oems row
// carrying the account signing public key (static mode). Idempotent upsert;
// skipped (non-fatal) if the account key env var is not configured yet.
async function ensureMentraAccountOem(): Promise<void> {
  const pubB64 = process.env.MENTRA_ACCOUNT_JWT_PUBLIC_KEY?.trim();
  if (!pubB64) {
    logger.warn("MENTRA_ACCOUNT_JWT_PUBLIC_KEY not set; skipping mentra account OEM seed");
    return;
  }
  const publicKey = `-----BEGIN PUBLIC KEY-----\n${pubB64}\n-----END PUBLIC KEY-----`;
  await OemModel.updateOne(
    { tenantId: "mentra" },
    {
      $set: { displayName: "Mentra", publicKeyMode: "static", publicKey, disabled: false },
    },
    { upsert: true },
  );
  logger.info("ensured mentra account OEM row");
}

async function backfillLegacyUserIdentityFields(): Promise<void> {
  const collection = mongoose.connection.collection(USERS_COLLECTION);
  const result = await collection.updateMany(
    {
      tenantId: { $exists: false },
      tenantUserId: { $exists: false },
      oemId: { $type: "string" },
      oemUserId: { $type: "string" },
    },
    [
      {
        $set: {
          tenantId: "$oemId",
          tenantUserId: "$oemUserId",
        },
      },
    ],
  );

  if (result.modifiedCount > 0) {
    logger.info(
      { collection: USERS_COLLECTION, modifiedCount: result.modifiedCount },
      "backfilled legacy user identity fields",
    );
  }
}

// Refresh tokens minted before the oemId -> tenantId rename still carry `oemId`
// and no `tenantId`. refreshSession requires `tenantId` (and now resolves the
// tenant against OEM/enterprise records), so without this backfill those
// sessions fail to refresh with "incomplete identity" until the client
// re-exchanges. Mirrors backfillLegacyUserIdentityFields and is idempotent.
async function backfillLegacyRefreshTokenTenant(): Promise<void> {
  const collection = mongoose.connection.collection(REFRESH_TOKENS_COLLECTION);
  const result = await collection.updateMany(
    {
      tenantId: { $exists: false },
      oemId: { $type: "string" },
    },
    [{ $set: { tenantId: "$oemId" } }],
  );

  if (result.modifiedCount > 0) {
    logger.info(
      { collection: REFRESH_TOKENS_COLLECTION, modifiedCount: result.modifiedCount },
      "backfilled legacy refresh token tenant id",
    );
  }
}

/**
 * Earlier releases built the change feed's `seq` index plain (Azure Cosmos DB for MongoDB in RU mode,
 * which Private Cloud used then, cannot add a unique index to a collection that holds documents). Drop
 * it, so the unique one of the same name can be built in its place. Every `seq` comes from the feed's
 * counter, so no two events share one.
 */
async function replacePlainSeqIndex(): Promise<void> {
  const collection = WorkspaceAuditEventModel.collection;
  const { name } = SEQ_INDEX.options;
  try {
    const indexes = await collection.indexes().catch(() => []); // a fresh database has no collection yet
    if (!indexes.some((index) => index.name === name && !index.unique)) return;
    await collection.dropIndex(name);
    logger.info({ collection: collection.collectionName, index: name }, "dropped the plain seq index");
  } catch (error) {
    logger.error({ error: (error as Error)?.message }, "failed to drop the plain seq index");
  }
}

/**
 * If the unique `seq` index cannot be built (two events sharing a number would stop it), the feed still
 * gets a plain one, so its reads stay indexed; the next start tries the unique one again.
 */
async function keepSeqIndexed(): Promise<void> {
  const collection = WorkspaceAuditEventModel.collection;
  try {
    await collection.createIndex(SEQ_INDEX.key, SEQ_INDEX.options); // nothing to do once it is built
  } catch (uniqueError) {
    try {
      await collection.createIndex(SEQ_INDEX.key, { name: SEQ_INDEX.options.name });
      logger.error(
        { collection: collection.collectionName, error: (uniqueError as Error)?.message },
        "the unique seq index could not be built; built a plain one in its place",
      );
    } catch (error) {
      logger.error({ error: (error as Error)?.message }, "failed to index the change feed by seq");
    }
  }
}

async function dropLegacyUserIdentityIndex(): Promise<void> {
  const collection = mongoose.connection.collection(USERS_COLLECTION);
  let indexes;
  try {
    indexes = await collection.indexes();
  } catch {
    return; // collection does not exist yet (fresh database)
  }
  const hasLegacyIndex = indexes.some(
    (index) => index.name === LEGACY_USER_IDENTITY_INDEX,
  );

  if (!hasLegacyIndex) return;

  await collection.dropIndex(LEGACY_USER_IDENTITY_INDEX);
  logger.info(
    { collection: USERS_COLLECTION, index: LEGACY_USER_IDENTITY_INDEX },
    "dropped legacy user identity index",
  );
}

async function dedupeUserIdentityRows(): Promise<void> {
  const collection = mongoose.connection.collection(USERS_COLLECTION);
  const duplicateGroups = await collection
    .aggregate<DuplicateUserGroup>([
      {
        $match: {
          tenantId: { $type: "string" },
          tenantUserId: { $type: "string" },
        },
      },
      {
        $group: {
          _id: { tenantId: "$tenantId", tenantUserId: "$tenantUserId" },
          users: { $push: { _id: "$_id", mentraUserId: "$mentraUserId", createdAt: "$createdAt" } },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
    ])
    .toArray();

  let deletedCount = 0;
  let updatedRefreshTokenCount = 0;

  for (const group of duplicateGroups) {
    // Sort each duplicate group in-process. Cosmos DB's Mongo API rejects the
    // former collection-wide {createdAt,_id} aggregation sort unless customers
    // manually provision a composite index, even for a fresh empty database.
    const [keeper, ...duplicates] = [...group.users].sort((left, right) => {
      const createdAtDelta = (left.createdAt?.getTime() ?? 0) - (right.createdAt?.getTime() ?? 0);
      return createdAtDelta || left._id.toString().localeCompare(right._id.toString());
    });
    if (!keeper || duplicates.length === 0) continue;

    const duplicateUserIds = duplicates.map((user) => user.mentraUserId);
    const refreshUpdate = await RefreshTokenModel.updateMany(
      { mentraUserId: { $in: duplicateUserIds } },
      { $set: { mentraUserId: keeper.mentraUserId } },
    );
    updatedRefreshTokenCount += refreshUpdate.modifiedCount;

    const deleteResult = await collection.deleteMany({
      _id: { $in: duplicates.map((user) => user._id) },
    });
    deletedCount += deleteResult.deletedCount ?? 0;
  }

  if (duplicateGroups.length > 0) {
    logger.warn(
      {
        collection: USERS_COLLECTION,
        duplicateGroups: duplicateGroups.length,
        deletedCount,
        updatedRefreshTokenCount,
      },
      "deduped user identity rows before ensuring current unique index",
    );
  }
}

/**
 * Delete the one-workspace guard documents an earlier release wrote into the memberships collection. They carry
 * none of a membership's fields, so no listing ever read them; their `_id` is "ows:<mentraUserId>".
 */
export async function removeOneWorkspaceGuards(): Promise<number> {
  const result = await WorkspaceMembershipModel.collection.deleteMany({ _id: { $regex: "^ows:" } } as any);
  if (result.deletedCount > 0) logger.info({ deleted: result.deletedCount }, "removed one-workspace guards");
  return result.deletedCount;
}
