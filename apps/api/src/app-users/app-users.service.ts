import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { type Db, type AppUser, appUserQueries, projectQueries } from '@eve/db';
import {
  generateAppSessionId,
  generateAppUserId,
  generateMagicLinkWrapId,
  loadConfig,
  type AppSessionExchangeResponse,
  type AppSessionResolveResponse,
  type AppUserLinkRequest,
  type AppUserLinkResponse,
  type AppUserListResponse,
  type AppUserResponse,
  type AppUsersConfig,
} from '@eve/shared';
import type { AuthUser } from '../auth/auth.types.js';
import { hashEmail, parseProjectAuthConfig } from '../auth/auth.util.js';
import { ProjectHosts } from '../auth/project-hosts.js';
import { EventsService } from '../events/events.service.js';

/**
 * Links per address per environment, and per environment for addresses that
 * are not app users yet (so a flood of new addresses never locks out existing
 * app users).
 */
export const APP_USER_LINK_LIMITS = [
  { scope: 'address', count: 5, windowMs: 15 * 60 * 1000 },
  { scope: 'environment', count: 500, windowMs: 60 * 60 * 1000 },
] as const;

/** How long the one-time code minted at confirmation lasts. */
export const APP_USER_CODE_TTL_MS = 60 * 1000;

/** A session's sliding expiry is written at most this often. */
const SESSION_TOUCH_GAP_SECONDS = 60 * 60;

/** `mlw_<26 base32>.<43 base64url>`: an app-user link's wrap id and secret. */
const APP_USER_LINK_TOKEN = /^(mlw_[0-9a-z]{26})\.([A-Za-z0-9_-]{43})$/;

export class AppUserLinkRateLimited extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super({ statusCode: 429, message: 'Too many sign-in links; try again later', retry_after_seconds: retryAfterSeconds }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

type AppUserEventType =
  | 'auth.app_user.link_minted'
  | 'auth.app_user.enrolled'
  | 'auth.app_user.signed_in'
  | 'auth.app_user.signed_out'
  | 'auth.app_user.removed';

/**
 * App users: people who sign in to one environment of one project's app by
 * an email link, with no org membership. Their own identity space: never a
 * users row, never a token subject. See docs/plans/app-users-plan.md.
 *
 * Who may call:
 * - links and sessions: only the service token of that project and
 *   environment;
 * - list, show, remove: that service token, or a user holding
 *   app_users:read / app_users:write in the project (checked by the guard).
 * Job, service-principal, app-link and app-audience tokens never.
 */
@Injectable()
export class AppUsersService {
  private readonly logger = new Logger(AppUsersService.name);
  private readonly appUsers: ReturnType<typeof appUserQueries>;
  private readonly projects: ReturnType<typeof projectQueries>;
  private readonly hosts: ProjectHosts;

  constructor(
    @Inject('DB') db: Db,
    @Optional() private readonly events?: EventsService,
  ) {
    this.appUsers = appUserQueries(db);
    this.projects = projectQueries(db);
    this.hosts = new ProjectHosts(db);
  }

  // ------------------------------------------------------------ links

  async mintLink(caller: AuthUser, projectId: string, envName: string, body: AppUserLinkRequest): Promise<AppUserLinkResponse> {
    assertCaller(caller, projectId, envName, { serviceOnly: true });
    const { project, settings } = await this.settings(projectId);

    const callbackUrl = await this.callbackUrl(project, envName, body.origin, settings);
    const known = await this.appUsers.findByEmail(projectId, envName, body.email);
    if (!known && !body.create) {
      throw new NotFoundException('No app user with that address');
    }

    const id = generateMagicLinkWrapId();
    const secret = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + settings.link_ttl_minutes * 60 * 1000);
    const limited = await this.appUsers.createLinkWithinLimits({
      id,
      project_id: projectId,
      env_name: envName,
      app_email: body.email,
      email_hash: hashEmail(body.email),
      app_user_id: known?.id ?? null,
      callback_url: callbackUrl,
      secret_hash: sha256(secret),
      app_state: body.state ?? null,
      expires_at: expiresAt,
    }, APP_USER_LINK_LIMITS);
    if (limited) {
      throw new AppUserLinkRateLimited(limited.retryAfterSeconds);
    }
    this.logger.log(`[app_user.link] mlw=${id.slice(0, 12)}... project=${projectId} env=${envName} known=${Boolean(known)}`);
    void this.emit(projectId, 'auth.app_user.link_minted', { env_name: envName, known: Boolean(known), app_user_id: known?.id ?? null });

    return {
      link: `${ssoBaseUrl()}/m/${id}.${secret}`,
      expires_at: expiresAt.toISOString(),
      known: Boolean(known),
      app_user_id: known?.id ?? null,
    };
  }

  /**
   * For the SSO's confirmation page: what the link is for, with the whole
   * address, so a person sent someone else's link sees whose it is (a masked
   * address can look like their own). Never consumes.
   */
  async inspectLink(token: string) {
    const parsed = parseLinkToken(token);
    if (!parsed) return { found: false as const };
    const link = await this.appUsers.inspectLink(parsed.id, sha256(parsed.secret));
    if (!link.found) return { found: false as const };
    return {
      found: true as const,
      kind: 'app_user' as const,
      project_id: link.project_id,
      env_name: link.env_name,
      email: link.app_email,
      destination_host: new URL(link.callback_url).host,
      expires_at: link.expires_at,
      expired: link.expired,
      consumed: link.consumed,
      get_count: link.get_count,
    };
  }

  /**
   * The SSO's confirmation POST: enrol the address if new, mark the link
   * used, and return a one-time code for the environment's callback.
   */
  async confirmLink(token: string): Promise<
    | { status: 'ok'; project_id: string; callback_url: string; code: string }
    | { status: 'expired' | 'already_consumed' | 'unknown' | 'full' }
  > {
    const parsed = parseLinkToken(token);
    if (!parsed) return { status: 'unknown' };
    const secretHash = sha256(parsed.secret);

    const preview = await this.appUsers.inspectLink(parsed.id, secretHash);
    if (!preview.found) return { status: 'unknown' };
    const current = await this.enabledProject(preview.project_id);
    if (!current) return { status: 'unknown' };
    const { project, settings } = current;
    // The callback was checked at minting; a host or the manifest's path can
    // change hands or move while the link waits, so check it again.
    if (!(await this.isOwnCallback(project, preview.env_name, preview.callback_url, settings))) {
      this.logger.log(`[app_user.confirm_failed] mlw=${parsed.id.slice(0, 12)}... reason=callback_moved`);
      return { status: 'expired' };
    }

    const code = randomBytes(32).toString('base64url');
    const result = await this.appUsers.confirmLink({
      id: parsed.id,
      secret_hash: secretHash,
      new_app_user_id: generateAppUserId(),
      max: settings.max ?? null,
      code_hash: sha256(code),
      code_expires_at: new Date(Date.now() + APP_USER_CODE_TTL_MS),
    });
    if (result.status !== 'ok') {
      this.logger.log(`[app_user.confirm_failed] mlw=${parsed.id.slice(0, 12)}... reason=${result.status}`);
      return { status: result.status };
    }
    const latencyMs = Math.max(0, Date.now() - result.created_at.getTime());
    this.logger.log(
      `[app_user.confirm] mlw=${parsed.id.slice(0, 12)}... project=${result.project_id} env=${result.env_name} enrolled=${result.enrolled} get_count=${result.get_count} latency_ms=${latencyMs}`,
    );
    if (result.enrolled) {
      void this.emit(result.project_id, 'auth.app_user.enrolled', { env_name: result.env_name, app_user_id: result.app_user.id });
    }
    return { status: 'ok', project_id: result.project_id, callback_url: result.callback_url, code };
  }

  // --------------------------------------------------------- sessions

  async exchange(caller: AuthUser, projectId: string, envName: string, code: string): Promise<AppSessionExchangeResponse> {
    assertCaller(caller, projectId, envName, { serviceOnly: true });
    const { settings } = await this.settings(projectId);

    const redeemed = await this.appUsers.redeemCode(sha256(code), projectId, envName);
    if (!redeemed) {
      throw new UnauthorizedException('Invalid or expired code');
    }
    const session = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + settings.session_days * 24 * 60 * 60 * 1000);
    await this.appUsers.createSession({
      id: generateAppSessionId(),
      app_user_id: redeemed.app_user.id,
      token_hash: sha256(session),
      expires_at: expiresAt,
    });
    await this.appUsers.recordSignIn(redeemed.app_user.id);
    void this.emit(projectId, 'auth.app_user.signed_in', { env_name: envName, app_user_id: redeemed.app_user.id });

    return {
      session,
      expires_at: expiresAt.toISOString(),
      app_user: sessionUser(redeemed.app_user),
      state: redeemed.app_state,
    };
  }

  async resolve(caller: AuthUser, projectId: string, envName: string, session: string): Promise<AppSessionResolveResponse> {
    assertCaller(caller, projectId, envName, { serviceOnly: true });
    const { settings } = await this.settings(projectId);

    const live = await this.appUsers.findLiveSession(sha256(session), projectId, envName);
    if (!live) {
      throw new UnauthorizedException('No session');
    }
    const slid = new Date(Date.now() + settings.session_days * 24 * 60 * 60 * 1000);
    const touched = await this.appUsers.touchSession(live.session_id, slid, SESSION_TOUCH_GAP_SECONDS);
    return {
      expires_at: (touched ? slid : live.expires_at).toISOString(),
      app_user: sessionUser(live.app_user),
    };
  }

  async end(caller: AuthUser, projectId: string, envName: string, session: string): Promise<{ ended: boolean }> {
    assertCaller(caller, projectId, envName, { serviceOnly: true });
    await this.settings(projectId);
    const revoked = await this.appUsers.revokeSession(sha256(session), projectId, envName);
    if (revoked) {
      void this.emit(projectId, 'auth.app_user.signed_out', { env_name: envName, app_user_id: revoked.app_user_id });
    }
    return { ended: Boolean(revoked) };
  }

  // ----------------------------------------------------------- manage

  async list(caller: AuthUser, projectId: string, envName: string, query: { email?: string; limit: number; offset: number }): Promise<AppUserListResponse> {
    assertCaller(caller, projectId, envName, { serviceOnly: false });
    await this.settings(projectId);
    const { data, total } = await this.appUsers.listInEnv(projectId, envName, query);
    return {
      data: data.map(toResponse),
      pagination: { limit: query.limit, offset: query.offset, total },
    };
  }

  async show(caller: AuthUser, projectId: string, envName: string, appUserId: string): Promise<AppUserResponse> {
    assertCaller(caller, projectId, envName, { serviceOnly: false });
    await this.settings(projectId);
    const appUser = await this.appUsers.findInEnv(projectId, envName, appUserId);
    if (!appUser) throw new NotFoundException('App user not found');
    return toResponse(appUser);
  }

  async remove(caller: AuthUser, projectId: string, envName: string, appUserId: string): Promise<AppUserResponse> {
    assertCaller(caller, projectId, envName, { serviceOnly: false });
    await this.settings(projectId);
    const removed = await this.appUsers.remove(projectId, envName, appUserId);
    if (!removed) throw new NotFoundException('App user not found');
    void this.emit(projectId, 'auth.app_user.removed', { env_name: envName, app_user_id: removed.id }, caller);
    return toResponse(removed);
  }

  async pruneSessions(cutoff: Date): Promise<number> {
    return this.appUsers.pruneSessions(cutoff);
  }

  // ---------------------------------------------------------- helpers

  /** The project and its app-user settings; 404 unless app users are on. */
  private async settings(projectId: string) {
    const project = await this.projects.findById(projectId, { include_deleted: false });
    const settings = project ? parseProjectAuthConfig(this.logger, project.auth_config)?.app_users : undefined;
    if (!project || !settings?.enabled || !settings.callback_path) {
      throw new NotFoundException('Not found');
    }
    return { project, settings };
  }

  private async enabledProject(projectId: string) {
    try {
      return await this.settings(projectId);
    } catch {
      return null;
    }
  }

  /** Whether a stored callback is still this environment's own host at the manifest's path. */
  private async isOwnCallback(
    project: { id: string; org_id: string; slug: string },
    envName: string,
    callbackUrl: string,
    settings: AppUsersConfig,
  ): Promise<boolean> {
    try {
      const url = new URL(callbackUrl);
      return url.pathname === settings.callback_path
        && (await this.callbackUrl(project, envName, url.origin, settings)) === callbackUrl;
    } catch {
      return false;
    }
  }

  /** The callback URL for a link: one of the environment's own origins, plus the manifest's path. */
  private async callbackUrl(
    project: { id: string; org_id: string; slug: string },
    envName: string,
    origin: string,
    settings: AppUsersConfig,
  ): Promise<string> {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new BadRequestException('origin must be an origin such as https://app.example.com');
    }
    if (parsed.origin !== origin.replace(/\/$/, '')) {
      throw new BadRequestException('origin must be an origin such as https://app.example.com, with no path');
    }
    const config = loadConfig();
    // http only beside an SSO configured as http (a local cluster); an unset
    // SSO URL never allows it.
    const ssoProtocol = config.EVE_SSO_URL ? new URL(config.EVE_SSO_URL).protocol : 'https:';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ssoProtocol === 'http:')) {
      throw new BadRequestException('origin must be https');
    }
    const env = await this.hosts.environmentOf(project, parsed, config.EVE_DEFAULT_DOMAIN);
    if (env !== envName) {
      throw new BadRequestException("origin is not one of this environment's hosts");
    }
    return `${parsed.origin}${settings.callback_path}`;
  }


  private async emit(projectId: string, type: AppUserEventType, payload: Record<string, unknown>, actor?: AuthUser): Promise<void> {
    if (!this.events) return;
    const byUser = actor && !actor.is_service_token;
    try {
      await this.events.create(projectId, {
        type,
        source: 'auth' as never,
        actor_type: (byUser ? 'user' : 'system') as never,
        actor_id: byUser ? actor.user_id : null,
        payload_json: payload,
      } as never);
    } catch (err) {
      this.logger.warn(`Failed to emit ${type} for project=${projectId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Who may call app-user routes. The guard has already checked the route's
 * permission and that a scoped token addresses its own project.
 */
export function assertCaller(caller: AuthUser, projectId: string, envName: string, options: { serviceOnly: boolean }): void {
  if (caller.is_job_token || caller.is_service_principal || caller.is_app_link_token || caller.app_audience) {
    throw new ForbiddenException('This token may not manage app users');
  }
  if (caller.is_service_token) {
    if (caller.project_id !== projectId || caller.env_name !== envName) {
      throw new ForbiddenException("A service token reaches only its own environment's app users");
    }
    return;
  }
  if (options.serviceOnly) {
    throw new ForbiddenException("Only the environment's own service may do this");
  }
}

export function parseLinkToken(token: string): { id: string; secret: string } | null {
  const match = APP_USER_LINK_TOKEN.exec(token);
  return match ? { id: match[1], secret: match[2] } : null;
}


function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function ssoBaseUrl(): string {
  const config = loadConfig();
  return (config.EVE_SSO_URL ?? process.env.SSO_URL ?? 'http://sso.eve.lvh.me').replace(/\/$/, '');
}

function sessionUser(appUser: AppUser) {
  return { kind: 'app_user' as const, id: appUser.id, email: appUser.email };
}

function toResponse(appUser: AppUser): AppUserResponse {
  return {
    id: appUser.id,
    project_id: appUser.project_id,
    env_name: appUser.env_name,
    email: appUser.email,
    created_at: appUser.created_at.toISOString(),
    last_sign_in_at: appUser.last_sign_in_at?.toISOString() ?? null,
  };
}
