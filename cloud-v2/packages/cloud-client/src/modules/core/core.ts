/**
 * @fileoverview `cloud.core`: the device's stateless v2 REST calls.
 *
 * This is the simplest module: no live connection and no session state, so any
 * cloud pod can serve any call here. Each request goes through the shared HTTP
 * helper, which attaches the access token from `cloud.auth` as the Bearer, so
 * core never touches credentials itself.
 *
 * Today it exposes the unified report submission surface, the support
 * profile update, the Fleet report, the workspace calls, the miniapp
 * registry calls and the person's declared age.
 *
 * Guardrail: this is device-facing only. It deliberately carries none of the
 * Dev Console / OEM Portal / store web UI surface; those are separate clients.
 *
 * See docs/issues/004-cloud-client/spec.md ("cloud.core") and design.md
 * ("src/modules/core/core.ts").
 */
import type { HttpClient } from "../../http";
import type {
  DeclaredAge,
  FleetDesiredStateWithPins,
  FleetReport,
  RegistryRegisterRequest,
  RegistryRegisterResponse,
  RegistryStatusRequest,
  RegistryStatusResponse,
} from "@mentra/cloud-protocol";
import type {
  AcceptInvitationResult,
  DeclineInvitationResult,
  LeaveWorkspaceRequest,
  MyWorkspaceResponse,
  PendingInvitationsResponse,
} from "./workspace-types";
import type { AccountCallOptions, CoreTokenSource } from "./account-call";
import { Account } from "./account";
import { Fleet, type FleetReportOutcome } from "./fleet";
import { Registry } from "./registry";
import { Workspaces } from "./workspaces";
import {
  Reports,
  type AddReportArtifactsResult,
  type AddReportLogsOptions,
  type ReportAttachmentInput,
  type ReportLogEntry,
  type ReportLogCollectionUpdate,
  type ReportLogCollectionSnapshot,
  type ReportLogSource,
  type ReportStatus,
  type SubmitReportInput,
  type SubmitReportResult,
} from "./reports";
import {
  SupportProfiles,
  type SupportProfileUpdateResult,
  type SupportStateInput,
} from "./support-profile";

export type {
  AddReportArtifactsResult,
  AddReportLogsOptions,
  ReportAttachmentInput,
  ReportContext,
  ReportDetails,
  ReportKind,
  ReportLogEntry,
  ReportLogCollectionUpdate,
  ReportLogCollection,
  ReportLogCollectionSnapshot,
  ReportLogSource,
  ReportStatus,
  ReportSystemPriority,
  ReportTrigger,
  SubmitReportInput,
  SubmitReportResult,
} from "./reports";
export type { FleetAck, FleetAckResult, FleetReportOutcome } from "./fleet";
export {
  CoreRequestError,
  CoreResponseError,
  SessionChangedError,
  type AccountCallOptions,
  type CoreTokenSource,
} from "./account-call";
export type {
  SupportConnectionState,
  SupportProfileUpdateResult,
  SupportStateInput,
} from "./support-profile";

/** The dependencies `cloud.core` is wired with. */
export interface CoreDeps {
  http: HttpClient;
  /**
   * Where workspace, desired-state, registry and account calls get the signed-in account's Core token (`cloud.auth`).
   * Without it those calls reject, because they must be made as one account.
   */
  auth?: CoreTokenSource;
}

/**
 * `cloud.core`. Stateless REST grouped by resource.
 *
 * Each group is exposed as a plain object so callers write
 * `cloud.core.reports.submit()`. Methods are bound in the constructor so
 * destructuring a group keeps working.
 */
export class Core {
  readonly reports: {
    getLogCollection(reportId: string, signal?: AbortSignal): Promise<ReportLogCollectionSnapshot>;
    submit(input: SubmitReportInput, signal?: AbortSignal): Promise<SubmitReportResult>;
    updateLogCollection(
      reportId: string,
      source: ReportLogSource,
      update: ReportLogCollectionUpdate,
      signal?: AbortSignal,
    ): Promise<void>;
    addLogs(
      reportId: string,
      source: string,
      entries: ReportLogEntry[],
      options?: AddReportLogsOptions,
    ): Promise<AddReportArtifactsResult>;
    addScreenshots(
      reportId: string,
      images: ReportAttachmentInput[],
      signal?: AbortSignal,
    ): Promise<AddReportArtifactsResult>;
    addVideos(
      reportId: string,
      source: string,
      videos: ReportAttachmentInput[],
    ): Promise<AddReportArtifactsResult>;
    complete(reportId: string, signal?: AbortSignal): Promise<{ status: ReportStatus }>;
  };
  readonly supportProfile: {
    update(input: SupportStateInput): Promise<SupportProfileUpdateResult>;
  };
  readonly fleet: {
    /**
     * Rejects only for an authentication failure (`AuthExpiredError`, or an `HttpError` with status 401) or an abort.
     * Every other result, including any network or unexpected failure, is a `FleetReportOutcome`. `opts.bearer` sends
     * that Core token instead of the token source's.
     */
    report(batch: FleetReport, opts?: { signal?: AbortSignal; bearer?: string }): Promise<FleetReportOutcome>;
    /**
     * `GET /api/client/fleet/desired-state?pins=1&configuration=1`, validated; entries may be pinned and carry their
     * workspace's managed settings. Resolves only with a complete `managed` or `unmanaged` answer;
     * every failure rejects (`CoreRequestError`, `CoreResponseError`, `SessionChangedError`, auth errors, abort), so
     * none can be read as an empty set.
     */
    desiredState(opts?: AccountCallOptions): Promise<FleetDesiredStateWithPins>;
    /** `GET /api/client/fleet/configuration-files/<sha256>`: a managed setting's file, its bytes unchecked. */
    configurationFile(sha256: string, opts?: AccountCallOptions): Promise<Uint8Array>;
  };
  readonly workspaces: {
    /** `GET /api/client/workspaces/mine`. */
    mine(opts?: AccountCallOptions): Promise<MyWorkspaceResponse>;
    /** `GET /api/client/workspaces/invitations/mine`. */
    pendingInvitations(opts?: AccountCallOptions): Promise<PendingInvitationsResponse>;
    /** `POST /api/client/workspaces/invitations/:invitationId/accept`. */
    acceptInvitation(invitationId: string, opts?: AccountCallOptions): Promise<AcceptInvitationResult>;
    /** `POST /api/client/workspaces/invitations/:invitationId/decline`. */
    declineInvitation(invitationId: string, opts?: AccountCallOptions): Promise<DeclineInvitationResult>;
    /** `POST /api/client/workspaces/leave`, naming `opts.workspaceId` when given. */
    leave(opts?: AccountCallOptions & LeaveWorkspaceRequest): Promise<void>;
  };
  /** The miniapp registry (`registry.ts`). Each call is made as one account. */
  readonly registry: {
    /** `POST /api/client/registry/register`, at each install of a miniapp URL. */
    registerMiniappUrl(request: RegistryRegisterRequest, opts?: AccountCallOptions): Promise<RegistryRegisterResponse>;
    /** `POST /api/client/registry/status`: one batch of installed URLs. */
    registryStatus(request: RegistryStatusRequest, opts?: AccountCallOptions): Promise<RegistryStatusResponse>;
  };
  /** What the phone keeps on the signed-in person's account (`account.ts`). Each call is made as one account. */
  readonly account: {
    /** `GET /api/account/declared-age`: the age the person declared and when, both null until they answer. */
    declaredAge(opts?: AccountCallOptions): Promise<DeclaredAge>;
    /** `PUT /api/account/declared-age`: keep `age` as the person's declared age, dated now. */
    setDeclaredAge(age: number, opts?: AccountCallOptions): Promise<DeclaredAge>;
    /**
     * `POST /api/account/delete/company`: delete a company account's Mentra data, confirmed by a Microsoft token for
     * the same person issued in the last ten minutes.
     */
    deleteCompanyAccount(microsoftToken: string, opts?: AccountCallOptions): Promise<void>;
  };

  constructor(deps: CoreDeps) {
    const { http, auth } = deps;
    const reports = new Reports({ http });
    const supportProfiles = new SupportProfiles(http);
    const fleet = new Fleet(http, auth);
    const workspaces = new Workspaces(http, auth);
    const registry = new Registry(http, auth);
    const account = new Account(http, auth);

    this.reports = {
      submit: reports.submit.bind(reports),
      getLogCollection: reports.getLogCollection.bind(reports),
      updateLogCollection: reports.updateLogCollection.bind(reports),
      addLogs: reports.addLogs.bind(reports),
      addScreenshots: reports.addScreenshots.bind(reports),
      addVideos: reports.addVideos.bind(reports),
      complete: reports.complete.bind(reports),
    };
    this.supportProfile = {
      update: supportProfiles.update.bind(supportProfiles),
    };
    this.fleet = {
      report: fleet.report.bind(fleet),
      desiredState: fleet.desiredState.bind(fleet),
      configurationFile: fleet.configurationFile.bind(fleet),
    };
    this.workspaces = {
      mine: workspaces.mine.bind(workspaces),
      pendingInvitations: workspaces.pendingInvitations.bind(workspaces),
      acceptInvitation: workspaces.acceptInvitation.bind(workspaces),
      declineInvitation: workspaces.declineInvitation.bind(workspaces),
      leave: workspaces.leave.bind(workspaces),
    };
    this.registry = {
      registerMiniappUrl: registry.registerMiniappUrl.bind(registry),
      registryStatus: registry.registryStatus.bind(registry),
    };
    this.account = {
      declaredAge: account.declaredAge.bind(account),
      setDeclaredAge: account.setDeclaredAge.bind(account),
      deleteCompanyAccount: account.deleteCompanyAccount.bind(account),
    };
  }
}
