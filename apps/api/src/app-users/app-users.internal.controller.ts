import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/auth.decorator.js';
import { InternalCallers, InternalTokenGuard } from '../common/internal-token.guard.js';
import { AppUsersService } from './app-users.service.js';

/**
 * The SSO's side of an app user's sign-in link (`/m/mlw_<id>.<secret>`):
 * its confirmation page inspects the link, and the page's button confirms
 * it. Only the SSO calls these.
 */
@ApiTags('internal')
@Controller('internal/app-users/links')
@UseGuards(InternalTokenGuard)
export class AppUsersInternalController {
  constructor(private readonly service: AppUsersService) {}

  @Public()
  @Post('inspect')
  @InternalCallers('sso')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Inspect an app user's sign-in link for the confirmation page (never consumes)" })
  async inspect(@Body() body: { link_token?: string }) {
    const inspected = await this.service.inspectLink(String(body?.link_token ?? '').trim());
    if (!inspected.found) return { found: false };
    return { ...inspected, expires_at: inspected.expires_at.toISOString() };
  }

  @Public()
  @Post('confirm')
  @InternalCallers('sso')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Confirm an app user's sign-in link: returns the callback URL and a one-time code" })
  async confirm(@Body() body: { link_token?: string }) {
    return this.service.confirmLink(String(body?.link_token ?? '').trim());
  }
}
