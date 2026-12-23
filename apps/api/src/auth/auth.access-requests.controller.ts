import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  HttpCode,
  HttpStatus,
  UnauthorizedException,
  BadRequestException,
  NotFoundException,
  ConflictException,
  Inject,
  Logger,
} from '@nestjs/common';
import { ApiBody, ApiCreatedResponse, ApiOperation, ApiTags, ApiOkResponse } from '@nestjs/swagger';
import {
  type Db,
  accessRequestQueries,
  type AccessRequest,
  userQueries,
  identityQueries,
  membershipQueries,
  orgQueries,
} from '@eve/db';
import {
  generateAccessRequestId,
  generateUserId,
  generateIdentityId,
  generateOrgId,
  isNostrPublicKey,
  AccessRequestCreateRequestSchema,
  AccessRequestListResponseSchema,
  AccessRequestStatusResponseSchema,
  type AccessRequestCreateRequest,
  type AccessRequestResponse,
  type AccessRequestListResponse,
  type AccessRequestStatusResponse,
} from '@eve/shared';
import { Public } from './auth.decorator.js';
import { RequirePermission } from './permission.decorator.js';
import { readSshPublicKey } from './providers/index.js';
import { zodSchemaToOpenApi } from '../openapi.js';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe.js';
import { CurrentUser } from '../common/request-decorators.js';
import type { AuthUser } from './auth.types.js';

type PostgresLikeError = {
  code?: string;
  constraint?: string;
};

/** The public answer: anyone may ask, so it repeats nothing the request says. */
function toStatus(r: AccessRequest): AccessRequestStatusResponse {
  return { id: r.id, status: r.status, ...(r.status === 'approved' && r.org_id ? { org_id: r.org_id } : {}) };
}

/** The request in full, for an admin. */
function toResponse(r: AccessRequest): AccessRequestResponse {
  return {
    id: r.id,
    provider: r.provider,
    fingerprint: r.fingerprint,
    email: r.email,
    desired_org_name: r.desired_org_name,
    desired_org_slug: r.desired_org_slug,
    status: r.status,
    reviewed_at: r.reviewed_at?.toISOString() ?? null,
    review_notes: r.review_notes,
    user_id: r.user_id,
    org_id: r.org_id,
    created_at: r.created_at.toISOString(),
  };
}

// ---- Controller ----

@ApiTags('auth')
@Controller()
export class AuthAccessRequestsController {
  private readonly logger = new Logger(AuthAccessRequestsController.name);
  private readonly accessRequests: ReturnType<typeof accessRequestQueries>;
  private readonly users: ReturnType<typeof userQueries>;
  private readonly identities: ReturnType<typeof identityQueries>;
  private readonly memberships: ReturnType<typeof membershipQueries>;
  private readonly orgs: ReturnType<typeof orgQueries>;

  constructor(@Inject('DB') private readonly db: Db) {
    this.accessRequests = accessRequestQueries(db);
    this.users = userQueries(db);
    this.identities = identityQueries(db);
    this.memberships = membershipQueries(db);
    this.orgs = orgQueries(db);
  }

  // ============================================================
  // Unauthenticated — agent-facing
  // ============================================================

  @Post('auth/request-access')
  @Public()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Submit an access request (unauthenticated)' })
  @ApiBody({ schema: zodSchemaToOpenApi(AccessRequestCreateRequestSchema, 'AccessRequestCreateRequest') })
  @ApiCreatedResponse({
    description: 'The request, or the one already pending for this key',
    schema: zodSchemaToOpenApi(AccessRequestStatusResponseSchema, 'AccessRequestStatusResponse'),
  })
  async submitRequest(
    @Body(new ZodValidationPipe(AccessRequestCreateRequestSchema)) body: AccessRequestCreateRequest,
  ): Promise<AccessRequestStatusResponse> {
    const key = this.readPublicKey(body);

    // One pending request a key: asking again gets the same one
    const existing = await this.accessRequests.findPendingByFingerprint(key.fingerprint);
    if (existing) {
      return toStatus(existing);
    }

    const id = generateAccessRequestId();
    const request = await this.accessRequests.create({
      id,
      provider: body.provider,
      public_key: key.publicKey,
      fingerprint: key.fingerprint,
      email: body.email,
      desired_org_name: body.desired_org_name,
      desired_org_slug: body.desired_org_slug,
    });

    this.logger.log(`Access request created: ${id} (${body.provider})`);
    return toStatus(request);
  }

  @Get('auth/request-access/:id')
  @Public()
  @ApiOperation({ summary: 'Poll access request status (unauthenticated)' })
  @ApiOkResponse({
    description: 'How the request stands',
    schema: zodSchemaToOpenApi(AccessRequestStatusResponseSchema, 'AccessRequestStatusResponse'),
  })
  async pollRequest(@Param('id') id: string): Promise<AccessRequestStatusResponse> {
    const request = await this.accessRequests.findById(id);
    if (!request) {
      throw new NotFoundException('Access request not found');
    }
    return toStatus(request);
  }

  // ============================================================
  // Admin — authenticated
  // ============================================================

  @Get('admin/access-requests')
  @RequirePermission('system:admin')
  @ApiOperation({ summary: 'List pending access requests (admin)' })
  @ApiOkResponse({
    description: 'Pending access requests',
    schema: zodSchemaToOpenApi(AccessRequestListResponseSchema, 'AccessRequestListResponse'),
  })
  async listRequests(): Promise<AccessRequestListResponse> {
    const requests = await this.accessRequests.listPending();
    return { data: requests.map(toResponse) };
  }

  @Post('admin/access-requests/:id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('system:admin')
  @ApiOperation({ summary: 'Approve an access request and provision org + user' })
  async approveRequest(
    @Param('id') id: string,
    @Body() body: { notes?: string } | undefined,
    @CurrentUser() caller: AuthUser | undefined,
  ): Promise<AccessRequestResponse> {
    const adminUserId = caller?.user_id;
    if (!adminUserId) {
      throw new UnauthorizedException('Authorization required');
    }

    try {
      const updated = await this.db.begin(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        const txAccessRequests = accessRequestQueries(tx);
        const txUsers = userQueries(tx);
        const txIdentities = identityQueries(tx);
        const txMemberships = membershipQueries(tx);
        const txOrgs = orgQueries(tx);
        const [accessReq] = await tx<AccessRequest[]>`
          SELECT * FROM access_requests
          WHERE id = ${id}
          FOR UPDATE
        `;

        if (!accessReq) {
          throw new NotFoundException('Access request not found');
        }
        if (accessReq.status === 'approved') {
          return accessReq;
        }
        if (accessReq.status !== 'pending') {
          throw new ConflictException(`Access request is already ${accessReq.status}`);
        }

        const orgSlug = accessReq.desired_org_slug ?? this.deriveSlug(accessReq.desired_org_name);

        // Recover safely from legacy partial failures where org was created but request stayed pending.
        const existingOrg = await txOrgs.findBySlug(orgSlug);
        let orgId: string;
        if (existingOrg) {
          if (existingOrg.name.toLowerCase() !== accessReq.desired_org_name.toLowerCase()) {
            throw new ConflictException(`Organization slug "${orgSlug}" already exists`);
          }
          orgId = existingOrg.id;
        } else {
          const org = await txOrgs.create({
            id: generateOrgId(),
            name: accessReq.desired_org_name,
            slug: orgSlug,
          });
          orgId = org.id;
        }

        // Reuse existing identity owner when fingerprint is already registered.
        let userId: string;
        let reusedIdentity = false;
        const existingIdentity = await txIdentities.findByFingerprint(accessReq.provider, accessReq.fingerprint);
        if (existingIdentity) {
          reusedIdentity = true;
          userId = existingIdentity.user_id;
          const identityUser = await txUsers.findById(userId);
          if (!identityUser) {
            throw new ConflictException('Identity points to a missing user');
          }
          if (accessReq.email && identityUser.email.toLowerCase() !== accessReq.email.toLowerCase()) {
            const emailOwner = await txUsers.findByEmail(accessReq.email);
            if (!emailOwner || emailOwner.id === identityUser.id) {
              await txUsers.update(identityUser.id, { email: accessReq.email });
            }
          }
        } else {
          const email = accessReq.email ?? `${orgSlug}@eve.local`;
          const user = await txUsers.create({
            id: generateUserId(),
            email,
            display_name: accessReq.desired_org_name,
            is_admin: false,
          });
          userId = user.id;
          await txIdentities.create({
            id: generateIdentityId(),
            user_id: userId,
            provider: accessReq.provider,
            public_key: accessReq.public_key,
            fingerprint: accessReq.fingerprint,
            label: 'access-request',
          });
        }

        // Preserve owner role and only promote non-owners to admin.
        const membership = await txMemberships.findOrgMembership(userId, orgId);
        const desiredRole = membership?.role === 'owner' ? 'owner' : 'admin';
        await txMemberships.upsertOrgMembership(orgId, userId, desiredRole);

        const notes = this.combineReviewNotes(
          body?.notes,
          existingOrg ? 'reused existing org' : null,
          reusedIdentity ? 'reused existing identity owner' : null,
        );
        const approved = await txAccessRequests.approve(id, adminUserId, userId, orgId, notes);
        if (!approved) {
          throw new ConflictException('Access request state changed, please retry');
        }

        return approved;
      });

      this.logger.log(`Access request approved: ${id} → user=${updated.user_id}, org=${updated.org_id}`);
      return toResponse(updated);
    } catch (error) {
      this.rethrowKnownApprovalErrors(error);
      throw error;
    }
  }

  @Post('admin/access-requests/:id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('system:admin')
  @ApiOperation({ summary: 'Reject an access request' })
  async rejectRequest(
    @Param('id') id: string,
    @Body() body: { notes?: string } | undefined,
    @CurrentUser() caller: AuthUser | undefined,
  ): Promise<AccessRequestResponse> {
    const adminUserId = caller?.user_id;
    if (!adminUserId) {
      throw new UnauthorizedException('Authorization required');
    }

    const accessReq = await this.accessRequests.findById(id);
    if (!accessReq) {
      throw new NotFoundException('Access request not found');
    }
    if (accessReq.status !== 'pending') {
      throw new ConflictException(`Access request is already ${accessReq.status}`);
    }

    const updated = await this.accessRequests.reject(id, adminUserId, body?.notes);
    this.logger.log(`Access request rejected: ${id}`);
    return toResponse(updated!);
  }

  // ---- Helpers ----

  /** The key a request names, as Eve stores it, with its fingerprint. */
  private readPublicKey(body: AccessRequestCreateRequest): { publicKey: string; fingerprint: string } {
    const text = body.public_key.trim();
    if (body.provider === 'nostr') {
      if (isNostrPublicKey(text)) return { publicKey: text.toLowerCase(), fingerprint: text.toLowerCase() };
      throw new BadRequestException('public_key must be a Nostr public key: 64 hex digits');
    }
    const key = readSshPublicKey(text);
    if (!key) throw new BadRequestException('public_key must be one SSH public key, as in ~/.ssh/id_ed25519.pub');
    return key;
  }

  private deriveSlug(name: string): string {
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '')
      .slice(0, 12);
    if (slug.length < 2 || !/^[a-z]/.test(slug)) {
      return `org${slug}`.slice(0, 12);
    }
    return slug;
  }

  private combineReviewNotes(...notes: Array<string | null | undefined>): string | null {
    const clean = notes
      .map((note) => note?.trim())
      .filter((note): note is string => Boolean(note));
    if (clean.length === 0) {
      return null;
    }
    return clean.join('; ');
  }

  private rethrowKnownApprovalErrors(error: unknown): void {
    if (!(error instanceof Error)) {
      return;
    }
    if (
      error instanceof NotFoundException ||
      error instanceof ConflictException ||
      error instanceof UnauthorizedException
    ) {
      throw error;
    }
    const pgError = error as PostgresLikeError;
    if (pgError.code === '23505' && pgError.constraint === 'identities_provider_fingerprint_key') {
      throw new ConflictException('Identity fingerprint is already registered');
    }
    if (pgError.code === '23505' && pgError.constraint === 'orgs_slug_key') {
      throw new ConflictException('Organization slug already exists');
    }
    if (pgError.code === '23505' && pgError.constraint === 'users_email_key') {
      throw new ConflictException('User email already exists');
    }
  }
}
