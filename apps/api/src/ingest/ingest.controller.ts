import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  Res,
  HttpCode,
  HttpStatus,
  DefaultValuePipe,
  ParseIntPipe,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { RequirePermission } from '../auth/permission.decorator.js';
import type { AuthUser } from '../auth/auth.service.js';
import { IngestService } from './ingest.service.js';
import { JobFamilyService } from '../auth/job-family.service.js';
import { CurrentUser } from '../common/request-decorators.js';

@ApiTags('ingest')
@ApiBearerAuth()
@Controller('projects/:project_id/ingest')
export class IngestController {
  constructor(
    private readonly service: IngestService,
    private readonly jobFamily: JobFamilyService,
  ) {}

  @RequirePermission('projects:write')
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create ingest record and get upload URL' })
  @ApiParam({ name: 'project_id', description: 'Project ID', type: String })
  async create(
    @Param('project_id') projectId: string,
    @Body() body: {
      file_name: string;
      mime_type: string;
      size_bytes: number;
      title?: string;
      description?: string;
      instructions?: string;
      tags?: string[];
      source_channel?: string;
      callback_url?: string;
    },
    @CurrentUser() caller: AuthUser | undefined,
  ) {
    const actorType = caller?.is_service_principal ? 'app' : 'user';
    const actorId = caller?.user_id ?? null;
    return this.service.create(projectId, body, actorType, actorId);
  }

  @RequirePermission('projects:write')
  @Post(':ingest_id/confirm')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Confirm upload and trigger processing' })
  @ApiParam({ name: 'project_id', description: 'Project ID', type: String })
  @ApiParam({ name: 'ingest_id', description: 'Ingest record ID', type: String })
  @ApiQuery({ name: 'force', required: false, description: 'Skip content deduplication check' })
  async confirm(
    @Param('project_id') projectId: string,
    @Param('ingest_id') ingestId: string,
    @Query('force') force?: string,
  ) {
    return this.service.confirm(projectId, ingestId, {
      force: force === 'true' || force === '1',
    });
  }

  @RequirePermission('projects:read')
  @Get()
  @ApiOperation({ summary: 'List ingest records for a project' })
  @ApiParam({ name: 'project_id', description: 'Project ID', type: String })
  @ApiQuery({ name: 'status', required: false, description: 'Filter by status' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'offset', required: false, type: Number })
  async list(
    @Param('project_id') projectId: string,
    @Query('status') status?: string,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit?: number,
    @Query('offset', new DefaultValuePipe(0), ParseIntPipe) offset?: number,
    @CurrentUser() caller?: AuthUser,
  ) {
    const listed = await this.service.list(projectId, { status, limit, offset });
    // A job token sees the records of jobs it may read (rule jobs.family_scope).
    return { ...listed, items: await this.jobFamily.keepReached(caller, listed.items, (item) => item.job_id) };
  }

  @RequirePermission('projects:read')
  @Get(':ingest_id')
  @ApiOperation({ summary: 'Get ingest record details' })
  @ApiParam({ name: 'project_id', description: 'Project ID', type: String })
  @ApiParam({ name: 'ingest_id', description: 'Ingest record ID', type: String })
  async show(
    @Param('project_id') projectId: string,
    @Param('ingest_id') ingestId: string,
    @CurrentUser() caller?: AuthUser,
  ) {
    await this.holdIngest(caller, projectId, ingestId);
    return this.service.findById(projectId, ingestId);
  }

  @RequirePermission('projects:read')
  @Get(':ingest_id/download')
  @ApiOperation({ summary: 'Redirect to presigned download URL for ingested file' })
  @ApiParam({ name: 'project_id', description: 'Project ID', type: String })
  @ApiParam({ name: 'ingest_id', description: 'Ingest record ID', type: String })
  async download(
    @Param('project_id') projectId: string,
    @Param('ingest_id') ingestId: string,
    @Res() res: { status(code: number): { redirect(url: string): void } },
    @CurrentUser() caller?: AuthUser,
  ) {
    await this.holdIngest(caller, projectId, ingestId);
    const url = await this.service.getDownloadUrl(projectId, ingestId);
    res.status(302).redirect(url);
  }

  /** A job token reaches an ingest record only through a job it may read (rule jobs.family_scope). */
  private async holdIngest(caller: AuthUser | undefined, projectId: string, ingestId: string): Promise<void> {
    if (!caller?.is_job_token) return;
    const jobId = await this.service.jobIdOf(projectId, ingestId);
    if (jobId) await this.jobFamily.holdJob(caller, jobId);
  }
}
