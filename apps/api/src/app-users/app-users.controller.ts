import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import {
  AppSessionEndResponseSchema,
  AppSessionExchangeRequestSchema,
  AppSessionExchangeResponseSchema,
  AppSessionRequestSchema,
  AppSessionResolveResponseSchema,
  AppUserLinkRequestSchema,
  AppUserLinkResponseSchema,
  AppUserListQuerySchema,
  AppUserListResponseSchema,
  AppUserSchema,
  type AppSessionExchangeResponse,
  type AppSessionResolveResponse,
  type AppUserLinkRequest,
  type AppUserLinkResponse,
  type AppUserListResponse,
  type AppUserResponse,
} from '@eve/shared';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../common/request-decorators.js';
import { RequirePermission } from '../auth/permission.decorator.js';
import { zodSchemaToOpenApi } from '../openapi.js';
import { ZodValidationPipe, validationFailedException } from '../pipes/zod-validation.pipe.js';
import { AppUserLinkRateLimited, AppUsersService } from './app-users.service.js';

/**
 * App users of one environment of a project's app: sign-in links, sessions,
 * and management. See docs/plans/app-users-plan.md.
 */
@ApiTags('app-users')
@ApiBearerAuth()
@Controller('projects/:project_id/envs/:env')
export class AppUsersController {
  constructor(private readonly service: AppUsersService) {}

  @RequirePermission('app_users:write')
  @Post('app-users/links')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Mint an app user's sign-in link (the environment's own service only)" })
  @ApiBody({ schema: zodSchemaToOpenApi(AppUserLinkRequestSchema, 'AppUserLinkRequest') })
  @ApiOkResponse({ schema: zodSchemaToOpenApi(AppUserLinkResponseSchema, 'AppUserLinkResponse') })
  async mintLink(
    @Param('project_id') projectId: string,
    @Param('env') envName: string,
    @Body(new ZodValidationPipe(AppUserLinkRequestSchema)) body: AppUserLinkRequest,
    @CurrentUser() caller: AuthUser,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AppUserLinkResponse> {
    try {
      return await this.service.mintLink(caller, projectId, envName, body);
    } catch (err) {
      if (err instanceof AppUserLinkRateLimited) {
        reply.header('Retry-After', String(err.retryAfterSeconds));
      }
      throw err;
    }
  }

  @RequirePermission('app_users:write')
  @Post('app-sessions')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Exchange a sign-in link's one-time code for an app session" })
  @ApiBody({ schema: zodSchemaToOpenApi(AppSessionExchangeRequestSchema, 'AppSessionExchangeRequest') })
  @ApiOkResponse({ schema: zodSchemaToOpenApi(AppSessionExchangeResponseSchema, 'AppSessionExchangeResponse') })
  async exchange(
    @Param('project_id') projectId: string,
    @Param('env') envName: string,
    @Body(new ZodValidationPipe(AppSessionExchangeRequestSchema)) body: { code: string },
    @CurrentUser() caller: AuthUser,
  ): Promise<AppSessionExchangeResponse> {
    return this.service.exchange(caller, projectId, envName, body.code);
  }

  @RequirePermission('app_users:write')
  @Post('app-sessions/resolve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Who an app session belongs to; slides its expiry' })
  @ApiBody({ schema: zodSchemaToOpenApi(AppSessionRequestSchema, 'AppSessionRequest') })
  @ApiOkResponse({ schema: zodSchemaToOpenApi(AppSessionResolveResponseSchema, 'AppSessionResolveResponse') })
  async resolve(
    @Param('project_id') projectId: string,
    @Param('env') envName: string,
    @Body(new ZodValidationPipe(AppSessionRequestSchema)) body: { session: string },
    @CurrentUser() caller: AuthUser,
  ): Promise<AppSessionResolveResponse> {
    return this.service.resolve(caller, projectId, envName, body.session);
  }

  @RequirePermission('app_users:write')
  @Post('app-sessions/end')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'End an app session' })
  @ApiBody({ schema: zodSchemaToOpenApi(AppSessionRequestSchema, 'AppSessionRequest') })
  @ApiOkResponse({ schema: zodSchemaToOpenApi(AppSessionEndResponseSchema, 'AppSessionEndResponse') })
  async end(
    @Param('project_id') projectId: string,
    @Param('env') envName: string,
    @Body(new ZodValidationPipe(AppSessionRequestSchema)) body: { session: string },
    @CurrentUser() caller: AuthUser,
  ): Promise<{ ended: boolean }> {
    return this.service.end(caller, projectId, envName, body.session);
  }

  @RequirePermission('app_users:read', 'app_users:write')
  @Get('app-users')
  @ApiOperation({ summary: "List an environment's app users" })
  @ApiOkResponse({ schema: zodSchemaToOpenApi(AppUserListResponseSchema, 'AppUserListResponse') })
  async list(
    @Param('project_id') projectId: string,
    @Param('env') envName: string,
    @Query() rawQuery: Record<string, unknown>,
    @CurrentUser() caller: AuthUser,
  ): Promise<AppUserListResponse> {
    const query = AppUserListQuerySchema.safeParse(rawQuery ?? {});
    if (!query.success) throw validationFailedException(query.error.issues);
    return this.service.list(caller, projectId, envName, query.data);
  }

  @RequirePermission('app_users:read', 'app_users:write')
  @Get('app-users/:app_user_id')
  @ApiOperation({ summary: 'Show an app user' })
  @ApiOkResponse({ schema: zodSchemaToOpenApi(AppUserSchema, 'AppUser') })
  async show(
    @Param('project_id') projectId: string,
    @Param('env') envName: string,
    @Param('app_user_id') appUserId: string,
    @CurrentUser() caller: AuthUser,
  ): Promise<AppUserResponse> {
    return this.service.show(caller, projectId, envName, appUserId);
  }

  @RequirePermission('app_users:write')
  @Delete('app-users/:app_user_id')
  @ApiOperation({ summary: 'Remove an app user: its sessions, links and codes go at once' })
  @ApiOkResponse({ schema: zodSchemaToOpenApi(AppUserSchema, 'AppUser') })
  async remove(
    @Param('project_id') projectId: string,
    @Param('env') envName: string,
    @Param('app_user_id') appUserId: string,
    @CurrentUser() caller: AuthUser,
  ): Promise<AppUserResponse> {
    return this.service.remove(caller, projectId, envName, appUserId);
  }
}
