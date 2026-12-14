import * as jose from "jose";

/**
 * Public JWKS endpoints for every Mentra-hosted environment, in fallback order.
 * A miniapp token is signed by exactly one environment, but environments reuse
 * the same `kid`s with different key material, so we cannot pick the right key
 * by `kid` alone. Verification tries each endpoint in order and accepts the
 * first whose key validates the signature. See docs/issues/017.
 *
 * Deprecated as a default: a backend that trusts every Core accepts a dev or
 * staging token for a production user. Bind it to its own Core instead
 * ({@link MentraAuthOptions.coreUrl}, `MENTRA_CORE_URL`); see CORE-BINDING.md.
 */
export const MENTRA_JWKS_URLS = [
  "https://core.mentraglass.com/.well-known/jwks.json", // prod
  "https://core.staging.us-west-2.mentraglass.com/.well-known/jwks.json", // staging
  "https://core.dev.us-west-2.mentraglass.com/.well-known/jwks.json", // dev
  "https://core.debug.us-west-2.mentraglass.com/.well-known/jwks.json", // debug
];
/**
 * Core's default issuer (`CLOUD_CORE_ISSUER` unset). A Core may instead name
 * itself by its origin. A Core-bound verifier accepts either, but only from
 * that Core's key set, so tokens minted before a Core switched still verify.
 */
export const LEGACY_CORE_ISSUER = "cloud-core";
const DEFAULT_ISSUER = LEGACY_CORE_ISSUER;
/** Where a Core publishes its key set, under its public URL. */
const CORE_JWKS_PATH = "/.well-known/jwks.json";
/** Settings that pick key sets or issuers themselves, so a Core binding can't be combined with them. */
const UNBOUND_ENV_KEYS = ["MENTRA_AUTH_JWKS_URLS", "MENTRA_AUTH_JWKS_URL", "MENTRA_AUTH_ISSUERS", "MENTRA_AUTH_ISSUER"] as const;
const DEFAULT_CLOCK_TOLERANCE = "2 minutes";
const DEFAULT_ALGORITHMS = ["EdDSA"] as const;
/**
 * The key IDs Core signs miniapp tokens under. Core's key set also publishes
 * keys for other token types, so a miniapp token is accepted only under these.
 */
const DEFAULT_KEY_IDS = ["mentra-miniapp-1"] as const;
const DEFAULT_CONTEXT_KEY = "mentraAuth";
/** The realm of the sign-in challenge, {@link mentraSignInChallenge}. */
const SIGN_IN_REALM = "mentra";
/** Package names the challenge can carry as a quoted string without escaping. */
const CHALLENGE_PACKAGE_NAME = /^[A-Za-z0-9._-]+$/;

/** The roles a person can hold in a workspace, least to most privileged. */
export const MENTRA_WORKSPACE_ROLES = ["member", "developer", "admin", "owner"] as const;
export type MentraWorkspaceRole = (typeof MENTRA_WORKSPACE_ROLES)[number];

export interface VerifiedMentraAuth {
  mentraUserId: string;
  tenantId?: string;
  /**
   * The user's verified Mentra account email, when Core could resolve one.
   * Absent for OEM accounts and unverified addresses. Key stored data on
   * `mentraUserId`: the email can change, the subject cannot.
   */
  email?: string;
  /**
   * The account's full name, when it has one (Google sign-in sets it; an
   * email and password account has none): what to call the person. Never
   * the email copied in, never empty.
   */
  name?: string;
  packageName: string;
  tokenId?: string;
  expiresAt?: number;
  issuedAt?: number;
  /**
   * The paid features Core granted this user for this miniapp when it minted
   * the token, from the token's `features` claim. Empty when the claim is
   * absent or malformed (not a list of strings): a malformed claim never grants
   * a feature.
   *
   * The claim is honored from any key set this verifier trusts, because the
   * token's signature is what vouches for it. A backend bound to its Core
   * ({@link MentraAuthOptions.coreUrl}) honors only that Core; an unbound one,
   * by default, every Mentra Core (prod, staging, dev and debug). There is no
   * feature setting.
   */
  features: string[];
  /**
   * True when {@link features} includes `feature` (an exact, case-sensitive
   * match). Safe to destructure; it answers from the verified claim, whatever
   * is later done to the `features` array.
   */
  hasFeature(feature: string): boolean;
  /**
   * The person's workspace, from the token's `workspaceId` claim. Core names it
   * only in a token for a miniapp that the person's current workspace assigned
   * through Fleet, so a company's miniapp can admit exactly its own workspace's
   * members. `null` for every other miniapp, and always `null` for a local
   * build.
   */
  workspaceId: string | null;
  /**
   * The person's role in {@link workspaceId}, from the token's `workspaceRole`
   * claim: `member`, `developer`, `admin` or `owner`. A company's miniapp can
   * show an admin what a member doesn't see. `null` whenever `workspaceId` is,
   * for a role this library doesn't know, and for tokens from a Core that
   * doesn't name roles yet: treat `null` as the least privilege.
   */
  workspaceRole: MentraWorkspaceRole | null;
  /**
   * The name of {@link workspaceId}, from the token's `workspaceName` claim,
   * for showing the person which workspace they are in. `null` whenever
   * `workspaceId` is, and for tokens from a Core that doesn't name it yet or
   * couldn't read it in time: show something else then, never decide anything
   * by it.
   */
  workspaceName: string | null;
  /**
   * True when Core minted the token for a local-network build of this miniapp
   * (the `localBuild` claim). A local build can claim any package name, so its
   * tokens are refused unless the backend allows local builds
   * ({@link MentraAuthOptions.allowLocalBuilds}); a verified result is a local
   * build only on a backend that allows them.
   */
  localBuild: boolean;
  /**
   * The website the person signed in to, from the token's `client_id` claim:
   * set when Core issued the token to a registered website of this miniapp
   * (Sign in with Mentra), `null` when the Mentra App minted it for the
   * miniapp running on the phone. The token is the same person's either way;
   * use this to tell the two apart, for example to keep a route for the phone
   * only.
   */
  clientId: string | null;
  claims: jose.JWTPayload;
}

export interface MentraAuthOptions {
  /**
   * The packageName this backend serves. Miniapp auth tokens are audience-pinned
   * to exactly one packageName, so this should be the miniapp's packageName.
   */
  packageName?: string;
  /**
   * The public URL of the one Core this backend serves, such as
   * `https://core.mentraglass.com`: an origin, with no path. Only that Core's
   * key set (`<coreUrl>/.well-known/jwks.json`) is tried, and a token's `iss`
   * must name that Core, or be the legacy `cloud-core` from that key set.
   * Defaults to `MENTRA_CORE_URL`. It replaces `jwksUrl`, `jwksUrls` and
   * `issuer`, and their environment variables: combining them is refused with
   * `invalid_configuration`. See CORE-BINDING.md.
   */
  coreUrl?: string;
  /**
   * Refuse to start without a Core binding ({@link coreUrl} or
   * `MENTRA_CORE_URL`), rather than fall back to the JWKS settings or every
   * Mentra Core. Off by default.
   */
  requireCoreUrl?: boolean;
  /**
   * Explicit single JWKS URL. Overrides the built-in Mentra environment list and
   * disables fallback (only this URL is tried). Use for local or self-hosted Core.
   */
  jwksUrl?: string;
  /**
   * Explicit ordered list of JWKS URLs to try, first success wins. Overrides the
   * built-in Mentra environment list. Use for self-hosted multi-environment setups
   * or tests. Takes precedence over `jwksUrl`. Defaults to {@link MENTRA_JWKS_URLS}.
   */
  jwksUrls?: string[];
  /**
   * Expected token issuer. A key set served at `<origin>/.well-known/jwks.json`
   * also accepts its own Core's name, `<origin>`, which a Core puts in its
   * tokens when its `CLOUD_CORE_ISSUER` is its origin.
   */
  issuer?: string | string[];
  /**
   * Allowed signature algorithms. Defaults to EdDSA.
   */
  algorithms?: string[];
  /**
   * Accepted key IDs (`kid`). Defaults to the miniapp token key; tokens of any
   * other type that Core signs are refused even though Core publishes their keys.
   */
  keyIds?: string[];
  /**
   * jose clockTolerance option. Defaults to two minutes for mobile clock skew.
   */
  clockTolerance?: string | number;
  /**
   * Remote JWKS fetch timeout in milliseconds.
   */
  timeoutMs?: number;
  /**
   * Remote JWKS cache max age in milliseconds.
   */
  cacheMaxAgeMs?: number;
  /**
   * Remote JWKS cooldown duration in milliseconds.
   */
  cooldownMs?: number;
  /**
   * Accept tokens Core minted for local-network builds of this miniapp. A
   * local build has no domain to vouch for its package name, so it could
   * claim this miniapp's; turn this on only for a development backend. Off by
   * default: such a token is refused with the code `local_build_not_allowed`.
   * Defaults to `MENTRA_AUTH_ALLOW_LOCAL_BUILDS=true`.
   */
  allowLocalBuilds?: boolean;
}

export interface MentraAuthVariables {
  mentraAuth: VerifiedMentraAuth;
}

export interface MentraHonoOptions {
  /**
   * Hono context variable key. Defaults to "mentraAuth".
   */
  contextKey?: string;
  /**
   * Custom response for missing or rejected auth. Defaults to JSON 401.
   */
  onUnauthorized?: (error: MentraAuthError, c: HonoLikeContext) => Response | Promise<Response>;
}

export interface MentraMiniappFilesOptions {
  /**
   * Decide whether this verified person may have the miniapp's files. Only
   * `true` admits the request; anything else answers `403`. An error thrown
   * here propagates, and the files are not served.
   */
  authorize: (auth: VerifiedMentraAuth, c: HonoLikeContext) => boolean | Promise<boolean>;
  /**
   * Hono context variable key for an admitted request's verified auth.
   * Defaults to "mentraAuth".
   */
  contextKey?: string;
}

export interface HonoLikeContext {
  req: {
    header(name: string): string | undefined;
  };
  set(key: string, value: unknown): void;
  json(body: unknown, status?: number): Response;
  /**
   * The response once `next()` has run, as Hono's `c.res`. Optional: with
   * {@link header}, it lets `miniappFiles` keep admitted files out of shared
   * caches.
   */
  res?: Response;
  /** Set a response header, as Hono's `c.header`. Optional; see {@link res}. */
  header?(name: string, value: string): void;
}

export type HonoLikeNext = () => Promise<void>;
export type HonoLikeMiddleware = (c: HonoLikeContext, next: HonoLikeNext) => Promise<Response | void>;

/**
 * Why a token or request was refused:
 * - `missing_token`: no `Authorization: Bearer` header.
 * - `invalid_token`: not a miniapp token this backend accepts (signature, key,
 *   type, issuer, audience, expiry or subject).
 * - `local_build_not_allowed`: a genuine token for a local-network build, on a
 *   backend that doesn't allow local builds.
 * - `invalid_configuration`: the verifier itself is misconfigured.
 */
export type MentraAuthErrorCode =
  | "missing_token"
  | "invalid_token"
  | "local_build_not_allowed"
  | "invalid_configuration";

export class MentraAuthError extends Error {
  readonly code: MentraAuthErrorCode;

  constructor(message: string, code: MentraAuthErrorCode = "invalid_token") {
    super(message);
    this.name = "MentraAuthError";
    this.code = code;
  }
}

export class MentraAuth {
  /** The Core this verifier is bound to, as an origin, or undefined when it isn't bound to one. */
  readonly coreUrl: string | undefined;
  private readonly packageName: string;
  private readonly issuer: string | string[];
  private readonly algorithms: string[];
  private readonly keyIds: ReadonlySet<string>;
  private readonly clockTolerance: string | number;
  private readonly jwksUrls: string[];
  private readonly jwksSets: ReturnType<typeof jose.createRemoteJWKSet>[];
  /** The issuers accepted from each key set: the configured ones, and the key set's own Core. */
  private readonly jwksIssuers: string[][];
  private readonly allowLocalBuilds: boolean;
  /** Whether this verifier has already logged how to allow local builds. */
  private warnedLocalBuildRefused = false;

  constructor(options: MentraAuthOptions = {}) {
    this.packageName = resolvePackageName(options.packageName);
    this.allowLocalBuilds =
      options.allowLocalBuilds ?? env("MENTRA_AUTH_ALLOW_LOCAL_BUILDS")?.toLowerCase() === "true";
    const trust = resolveTrust(options);
    this.coreUrl = trust.coreUrl;
    this.issuer = trust.issuer;
    this.algorithms = options.algorithms ?? [...DEFAULT_ALGORITHMS];
    this.keyIds = new Set(options.keyIds ?? DEFAULT_KEY_IDS);
    this.clockTolerance = options.clockTolerance ?? DEFAULT_CLOCK_TOLERANCE;
    this.jwksUrls = trust.jwksUrls;
    const remoteOptions = {
      timeoutDuration: options.timeoutMs ?? 5_000,
      cacheMaxAge: options.cacheMaxAgeMs,
      cooldownDuration: options.cooldownMs ?? 30_000,
    };
    this.jwksSets = this.jwksUrls.map((url) =>
      jose.createRemoteJWKSet(new URL(url), remoteOptions),
    );
    const configured = Array.isArray(this.issuer) ? this.issuer : [this.issuer];
    this.jwksIssuers = this.jwksUrls.map((url) => {
      const core = keySetCore(url);
      return core && !configured.includes(core) ? [...configured, core] : [...configured];
    });
  }

  async verifyToken(token: string): Promise<VerifiedMentraAuth> {
    const payload = await this.verifyAcrossEnvironments(token);

    const subject = stringClaim(payload.sub);
    if (!subject) {
      throw new MentraAuthError("miniapp token missing subject");
    }

    const localBuild = localBuildClaim(payload.localBuild);
    if (localBuild && !this.allowLocalBuilds) {
      // A refused local build otherwise fails quietly in the miniapp, so say once what to change.
      if (!this.warnedLocalBuildRefused) {
        this.warnedLocalBuildRefused = true;
        console.warn(`[@mentra/auth] Refused a local build of ${this.packageName}. ${LOCAL_BUILD_HINT}`);
      }
      throw new MentraAuthError(
        `miniapp token rejected: this backend does not allow local builds. ${LOCAL_BUILD_HINT}`,
        "local_build_not_allowed",
      );
    }

    const features = featuresClaim(payload.features);
    const granted = new Set(features);
    // Core never names a workspace in a local build's token; should one
    // arrive anyway, a local build still gets none.
    const workspaceId = localBuild ? null : stringClaim(payload.workspaceId) ?? null;

    return {
      mentraUserId: subject,
      tenantId: stringClaim(payload.tenantId),
      ...(payload.email_verified === true && stringClaim(payload.email) ? { email: stringClaim(payload.email) } : {}),
      ...(stringClaim(payload.name)?.trim() ? { name: stringClaim(payload.name)!.trim() } : {}),
      packageName: this.packageName,
      tokenId: stringClaim(payload.jti),
      expiresAt: typeof payload.exp === "number" ? payload.exp : undefined,
      issuedAt: typeof payload.iat === "number" ? payload.iat : undefined,
      features,
      hasFeature: (feature) => granted.has(feature),
      workspaceId,
      // A role means nothing without the workspace it is held in.
      workspaceRole: workspaceId ? workspaceRoleClaim(payload.workspaceRole) : null,
      workspaceName: workspaceId ? workspaceNameClaim(payload.workspaceName) : null,
      localBuild,
      clientId: stringClaim(payload.client_id) ?? null,
      claims: payload,
    };
  }

  async verifyAuthHeader(header: string | undefined | null): Promise<VerifiedMentraAuth> {
    return this.verifyToken(extractBearerToken(header));
  }

  async verifyRequest(request: Request): Promise<VerifiedMentraAuth> {
    return this.verifyAuthHeader(request.headers.get("Authorization"));
  }

  hono(options: MentraHonoOptions = {}): HonoLikeMiddleware {
    const contextKey = options.contextKey ?? DEFAULT_CONTEXT_KEY;
    return async (c, next) => {
      try {
        c.set(contextKey, await this.verifyAuthHeader(c.req.header("Authorization")));
        return await next();
      } catch (error) {
        if (error instanceof MentraAuthError) {
          return options.onUnauthorized?.(error, c) ?? c.json({ error: error.message }, 401);
        }
        throw error;
      }
    };
  }

  /**
   * Gate a miniapp's files (its `miniapp.json` and ZIPs) behind a Mentra
   * sign-in. A request without a bearer token, or with one that doesn't verify
   * (expired included), gets `401` with the sign-in challenge for this
   * backend's package ({@link mentraSignInChallenge}); the Mentra App answers
   * it with that package's miniapp token and retries. A token `authorize`
   * refuses gets `403`, as does a local build's token on a backend that doesn't
   * allow local builds: a new token wouldn't change either answer. An admitted
   * request has its verified auth set on the context and goes on to `next()`,
   * and its response is marked `Cache-Control: private` when the context can
   * set headers, so a shared cache never hands a gated file to someone else.
   */
  miniappFiles(options: MentraMiniappFilesOptions): HonoLikeMiddleware {
    if (typeof options?.authorize !== "function") {
      throw new MentraAuthError("miniappFiles needs an authorize function", "invalid_configuration");
    }
    const contextKey = options.contextKey ?? DEFAULT_CONTEXT_KEY;
    const challenge = mentraSignInChallenge(this.packageName);
    return async (c, next) => {
      let auth: VerifiedMentraAuth;
      try {
        auth = await this.verifyAuthHeader(c.req.header("Authorization"));
      } catch (error) {
        if (!(error instanceof MentraAuthError)) throw error;
        if (error.code === "local_build_not_allowed") return refusal(c, 403, error.code, { message: error.message });
        return refusal(c, 401, "sign_in_required", { challenge });
      }
      if ((await options.authorize(auth, c)) !== true) {
        return refusal(c, 403, "access_denied");
      }
      c.set(contextKey, auth);
      await next();
      keepOutOfSharedCaches(c);
      return undefined;
    };
  }

  /**
   * Verify the token against each environment JWKS in order. A key-mismatch
   * (the token was signed by a different Mentra environment that happens to use
   * the same `kid`) falls through to the next endpoint. Any other failure means
   * the correct key already verified the signature and a claim (audience,
   * issuer, expiry) was rejected, so we stop and surface that immediately rather
   * than pointlessly retrying every environment.
   */
  private async verifyAcrossEnvironments(token: string): Promise<jose.JWTPayload> {
    // Pin the token type and key: Core's key set also carries the keys of its
    // access and sign-in tokens, which must never pass as miniapp tokens.
    let header: jose.ProtectedHeaderParameters;
    try {
      header = jose.decodeProtectedHeader(token);
    } catch {
      throw new MentraAuthError("miniapp token rejected: not a JWT");
    }
    if (header.kid === undefined || !this.keyIds.has(header.kid)) {
      throw new MentraAuthError("miniapp token rejected: unexpected key ID");
    }
    // The header is caller-controlled JSON: `typ` may be any type.
    const typ: unknown = header.typ;
    if (typ !== undefined && (typeof typ !== "string" || typ.toUpperCase() !== "JWT")) {
      throw new MentraAuthError("miniapp token rejected: unexpected token type");
    }
    const verifyOptions = {
      audience: this.packageName,
      algorithms: this.algorithms,
      clockTolerance: this.clockTolerance,
    };

    let lastKeyMismatch: Error | undefined;
    for (let i = 0; i < this.jwksSets.length; i++) {
      const isLast = i === this.jwksSets.length - 1;
      try {
        const result = await jose.jwtVerify(token, this.jwksSets[i], { ...verifyOptions, issuer: this.jwksIssuers[i] });
        return result.payload;
      } catch (err) {
        if (isKeyMismatchError(err) && !isLast) {
          lastKeyMismatch = err as Error;
          continue;
        }
        throw new MentraAuthError(`miniapp token rejected: ${(err as Error).message}`);
      }
    }

    // Only reachable if the URL list is empty; the loop otherwise returns or throws.
    throw new MentraAuthError(
      `miniapp token rejected: ${lastKeyMismatch?.message ?? "no JWKS endpoint configured"}`,
    );
  }
}

export function createMentraAuth(options: MentraAuthOptions = {}): MentraAuth {
  return new MentraAuth(options);
}

export async function verifyMentraToken(
  token: string,
  options: MentraAuthOptions = {},
): Promise<VerifiedMentraAuth> {
  return createMentraAuth(options).verifyToken(token);
}

export async function verifyMentraAuthHeader(
  header: string | undefined | null,
  options: MentraAuthOptions = {},
): Promise<VerifiedMentraAuth> {
  return createMentraAuth(options).verifyAuthHeader(header);
}

export function extractBearerToken(header: string | undefined | null): string {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!match?.[1]) {
    throw new MentraAuthError("missing bearer token", "missing_token");
  }
  return match[1];
}

/**
 * The sign-in challenge a miniapp server sends, on a `401`, for a file that
 * needs a Mentra sign-in: `Bearer realm="mentra", package="<packageName>"`.
 * It's the `WWW-Authenticate` value `miniappFiles` answers with; a server or
 * worker that verifies requests itself (`verifyRequest`) sends the same.
 */
export function mentraSignInChallenge(packageName: string): string {
  if (!CHALLENGE_PACKAGE_NAME.test(packageName)) {
    throw new MentraAuthError(
      "packageName cannot be named in a sign-in challenge: use letters, digits, dots, hyphens and underscores",
      "invalid_configuration",
    );
  }
  return `Bearer realm="${SIGN_IN_REALM}", package="${packageName}"`;
}

type JwksUrlOptions = Pick<MentraAuthOptions, "jwksUrl" | "jwksUrls" | "coreUrl">;

/**
 * The first JWKS URL that would be tried for these options (the production
 * Mentra endpoint by default). Provided for back-compat and diagnostics; the
 * verifier itself tries every URL in {@link mentraJwksUrls}.
 */
export function mentraJwksUrl(options: JwksUrlOptions = {}): string {
  return resolveJwksUrls(options)[0];
}

/**
 * The full ordered list of JWKS URLs that verification will try for these
 * options: the bound Core's key set alone, or else the JWKS settings, which
 * default to {@link MENTRA_JWKS_URLS} (all Mentra environments).
 */
export function mentraJwksUrls(options: JwksUrlOptions = {}): string[] {
  return resolveJwksUrls(options);
}

/**
 * A Core's public URL as the origin tokens name it by, such as
 * `https://core.mentraglass.com`. Refuses anything that isn't an HTTP(S)
 * origin, since its key set and issuer are derived from it.
 */
export function mentraCoreOrigin(coreUrl: string): string {
  let url: URL;
  try {
    url = new URL(coreUrl.trim());
  } catch {
    throw new MentraAuthError("the Core URL must be a URL, such as https://core.mentraglass.com", "invalid_configuration");
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new MentraAuthError(
      "the Core URL must be an origin, with no path, query or fragment, such as https://core.mentraglass.com",
      "invalid_configuration",
    );
  }
  return url.origin;
}

function resolvePackageName(packageName?: string): string {
  const value =
    packageName ??
    env("MENTRA_PACKAGE_NAME") ??
    env("MINIAPP_PACKAGE_NAME") ??
    env("PACKAGE_NAME");
  if (!value) {
    throw new MentraAuthError("packageName is required", "invalid_configuration");
  }
  return value;
}

interface Trust {
  coreUrl?: string;
  jwksUrls: string[];
  issuer: string | string[];
}

/**
 * Which key sets and issuers to trust. A Core binding (`coreUrl`, or else
 * `MENTRA_CORE_URL`) trusts that Core alone, and refuses the settings it
 * replaces rather than pick between them. Without one, the JWKS and issuer
 * settings apply as before, unless `requireCoreUrl` asks for a binding.
 */
function resolveTrust(options: MentraAuthOptions): Trust {
  const coreUrl = coreBinding(options);
  if (!coreUrl) {
    if (options.requireCoreUrl) {
      throw new MentraAuthError(
        "this backend needs its Core: set MENTRA_CORE_URL to the public URL of the Core it serves, such as https://core.mentraglass.com",
        "invalid_configuration",
      );
    }
    return { jwksUrls: resolveJwksUrls(options), issuer: resolveIssuer(options.issuer) };
  }
  const conflicting = [
    ...(options.jwksUrls?.length ? ["jwksUrls"] : []),
    ...(options.jwksUrl ? ["jwksUrl"] : []),
    ...(options.issuer !== undefined ? ["issuer"] : []),
    ...UNBOUND_ENV_KEYS.filter((name) => env(name)),
  ];
  if (conflicting.length > 0) {
    throw new MentraAuthError(
      `a backend bound to its Core trusts that Core's key set and issuer only: remove ${conflicting.join(", ")}`,
      "invalid_configuration",
    );
  }
  return { coreUrl, jwksUrls: [`${coreUrl}${CORE_JWKS_PATH}`], issuer: [coreUrl, LEGACY_CORE_ISSUER] };
}

/**
 * The Core a key set belongs to, when it is served where a Core serves its own
 * (`<origin>/.well-known/jwks.json`). A Core whose `CLOUD_CORE_ISSUER` is that
 * origin names itself by it in its tokens, so the name is accepted from that key set alone, whatever
 * issuers are configured: a token signed by one Core can never pass under
 * another Core's name.
 */
function keySetCore(jwksUrl: string): string | undefined {
  try {
    const url = new URL(jwksUrl);
    return url.pathname === CORE_JWKS_PATH && !url.search && !url.hash ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

function coreBinding(options: Pick<MentraAuthOptions, "coreUrl">): string | undefined {
  const coreUrl = options.coreUrl?.trim() || env("MENTRA_CORE_URL");
  return coreUrl ? mentraCoreOrigin(coreUrl) : undefined;
}

function resolveJwksUrls(options: JwksUrlOptions): string[] {
  const coreUrl = coreBinding(options);
  if (coreUrl) {
    return [`${coreUrl}${CORE_JWKS_PATH}`];
  }
  if (options.jwksUrls && options.jwksUrls.length > 0) {
    return [...options.jwksUrls];
  }
  if (options.jwksUrl) {
    return [options.jwksUrl];
  }

  const envList = env("MENTRA_AUTH_JWKS_URLS")
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (envList && envList.length > 0) {
    return envList;
  }

  const single = env("MENTRA_AUTH_JWKS_URL");
  if (single) {
    return [single];
  }

  return [...MENTRA_JWKS_URLS];
}

/**
 * True when a verification failure means the token was minted by a different
 * Mentra environment (matching `kid` resolves to the wrong key, or no key
 * matches at all), so verification should fall through to the next endpoint.
 * Claim failures (expired, wrong audience/issuer) are NOT key mismatches.
 */
function isKeyMismatchError(err: unknown): boolean {
  if (
    err instanceof jose.errors.JWSSignatureVerificationFailed ||
    err instanceof jose.errors.JWKSNoMatchingKey ||
    err instanceof jose.errors.JWKSMultipleMatchingKeys
  ) {
    return true;
  }
  const code = (err as { code?: unknown } | null)?.code;
  return (
    code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED" ||
    code === "ERR_JWKS_NO_MATCHING_KEY" ||
    code === "ERR_JWKS_MULTIPLE_MATCHING_KEYS"
  );
}

function resolveIssuer(issuer?: string | string[]): string | string[] {
  if (Array.isArray(issuer)) return issuer;
  if (issuer) return issuer;

  const issuers = env("MENTRA_AUTH_ISSUERS")
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (issuers && issuers.length > 0) return issuers;

  return env("MENTRA_AUTH_ISSUER") ?? DEFAULT_ISSUER;
}

/** How a development backend admits local builds, in every refusal of one. */
const LOCAL_BUILD_HINT =
  "On a development backend, set MENTRA_AUTH_ALLOW_LOCAL_BUILDS=true (or allowLocalBuilds: true); never on production.";

function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/**
 * The `features` claim as a list of keys. Core mints it as an array of strings;
 * anything else (absent, not an array, or an array with a non-string entry) is
 * read as no features rather than as a partial grant.
 */
function featuresClaim(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    return [];
  }
  return [...value];
}

/**
 * The `localBuild` claim. Core sets it to `true` on a local build's token and
 * leaves it out otherwise; any value but absent or `false` is read as a local
 * build, so a malformed claim never passes as an ordinary token.
 */
/** The `workspaceRole` claim: one of the roles this library knows, else null. */
function workspaceRoleClaim(value: unknown): MentraWorkspaceRole | null {
  return typeof value === "string" && (MENTRA_WORKSPACE_ROLES as readonly string[]).includes(value)
    ? (value as MentraWorkspaceRole)
    : null;
}

/** The `workspaceName` claim: a non-empty string, trimmed, else null. */
function workspaceNameClaim(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function localBuildClaim(value: unknown): boolean {
  return value !== undefined && value !== false;
}

/**
 * A refusal from `miniappFiles`: never cached, and carrying the challenge when
 * one is due. It starts from `c.json`, so headers earlier middleware set (CORS,
 * for one) are kept, and is copied so its headers can be set.
 */
function refusal(
  c: HonoLikeContext,
  status: 401 | 403,
  error: string,
  { challenge, message }: { challenge?: string; message?: string } = {},
): Response {
  const base = c.json(message ? { error, message } : { error }, status);
  const response = new Response(base.body, base);
  response.headers.set("Cache-Control", "no-store");
  if (challenge) response.headers.set("WWW-Authenticate", challenge);
  return response;
}

/**
 * Mark an admitted file's response `private`, keeping the files handler's
 * other directives but dropping those that let a shared cache store it
 * (`public`, `s-maxage`). A context that can't read or set headers is left
 * as it is.
 */
function keepOutOfSharedCaches(c: HonoLikeContext): void {
  if (!c.header || !c.res) return;
  const directives = (c.res.headers.get("Cache-Control") ?? "")
    .split(",")
    .map((directive) => directive.trim())
    .filter((directive) => directive && !/^(?:public|private|s-maxage)\b/i.test(directive));
  c.header("Cache-Control", ["private", ...directives].join(", "));
}

function stringClaim(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
