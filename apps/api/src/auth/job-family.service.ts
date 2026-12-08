import { Inject, Injectable } from '@nestjs/common';
import { jobQueries, type Db } from '@eve/db';
import { SecurityService } from '../security/security.service.js';
import type { AuthUser } from './auth.types.js';

/** Security rule: a job token reaches only its own job family (governed by the project). */
export const FAMILY_SCOPE_RULE = 'jobs.family_scope';

/**
 * The job whose family a caller is held to: a job token's own job. People,
 * services and service principals are not held, and nor is a job token
 * granted `jobs:admin`, which reaches every job in its project.
 */
export function familyReader(caller: AuthUser | null | undefined): string | null {
  if (!caller?.is_job_token || !caller.job_id) return null;
  if (caller.permissions?.includes('jobs:admin')) return null;
  return caller.job_id;
}

/** A job's own descendants are always in its family: no lookup needed. */
function isSelfOrBelow(readerJobId: string, jobId: string): boolean {
  return jobId === readerJobId || jobId.startsWith(`${readerJobId}.`);
}

/**
 * Rule jobs.family_scope (project, rule set 5). Every job has a family, set
 * when it is written (migration 00127): a job under a parent is in its
 * parent's family, a job a job token creates is in its creator's, a pipeline
 * run's steps share their run's, and any other job starts its own.
 *
 * A job token reaches the jobs of its own family and the jobs linked to one of
 * them by a dependency, by any route and method. Any other job in its
 * project is allowed and recorded under `audit`, and refused with 403 under
 * `strict`. Its project job lists show only its family under `strict`.
 */
@Injectable()
export class JobFamilyService {
  private readonly jobs: ReturnType<typeof jobQueries>;

  constructor(
    @Inject('DB') db: Db,
    private readonly security: SecurityService,
  ) {
    this.jobs = jobQueries(db);
  }

  /**
   * Hold a route to the caller's family: the job (`:job_id`) and the
   * pipeline run (`:runId`) it names, whatever the method.
   */
  async holdRoute(caller: AuthUser, request: { params?: Record<string, string> }): Promise<void> {
    if (!familyReader(caller)) return;
    const params = request.params ?? {};
    if (params.job_id) await this.holdJob(caller, params.job_id);
    if (params.runId) await this.holdRun(caller, params.runId);
  }

  /**
   * Hold a job token to a job it reaches: one of its family, or one linked
   * to its family by a dependency. A job that does not exist is left to the
   * route (404).
   */
  async holdJob(caller: AuthUser | undefined, jobId: string): Promise<void> {
    const reader = familyReader(caller);
    if (!reader || isSelfOrBelow(reader, jobId)) return;
    const [reach] = await this.jobs.reachFrom(reader, [jobId]);
    if (!reach || reach.kin || reach.linked) return;
    await this.refuse(caller!, reader, { job_id: jobId }, `job ${reader} may not reach job ${jobId}`);
  }

  /**
   * Hold a job token adding a job under a parent to its own family: the new
   * job joins the parent's family, so a link by dependency is not enough.
   */
  async holdParent(caller: AuthUser | undefined, parentId: string): Promise<void> {
    const reader = familyReader(caller);
    if (!reader || isSelfOrBelow(reader, parentId)) return;
    const [reach] = await this.jobs.reachFrom(reader, [parentId]);
    if (!reach || reach.kin) return;
    await this.refuse(caller!, reader, { parent_id: parentId }, `job ${reader} may not add a job under job ${parentId}, outside its family`);
  }

  /** Hold a job token to the pipeline runs of its family. A run that does not exist is left to the route. */
  async holdRun(caller: AuthUser | undefined, runId: string): Promise<void> {
    const reader = familyReader(caller);
    if (!reader) return;
    const reached = await this.jobs.runReachedFrom(reader, runId);
    if (reached !== false) return;
    await this.refuse(caller!, reader, { run_id: runId }, `job ${reader} may not reach pipeline run ${runId}`);
  }

  /**
   * A project job list as a job token may see it. Under `strict` the query
   * runs for its family alone, in SQL, so pages stay full. Otherwise it runs
   * whole, and a list holding other families' jobs is recorded under `audit`.
   */
  async listWithin<T extends { family_id: string }>(
    caller: AuthUser | undefined,
    projectId: string,
    query: (familyId: string | undefined) => Promise<T[]>,
  ): Promise<T[]> {
    const reader = familyReader(caller);
    if (!reader) return query(undefined);
    // A reader with no row has no family: its own id matches nothing it should not.
    const family = (await this.jobs.familyOf(reader)) ?? reader;
    if ((await this.security.effectiveProfile({ projectId }, 'project', FAMILY_SCOPE_RULE)) === 'strict') {
      return query(family);
    }
    const rows = await query(undefined);
    const others = rows.filter((row) => row.family_id !== family).length;
    if (others > 0) {
      await this.security.decide(FAMILY_SCOPE_RULE, {
        governing: 'project',
        projectId,
        actor: caller,
        detail: { reader_job_id: reader, other_family_jobs_listed: others },
      });
    }
    return rows;
  }

  /**
   * Of rows that may belong to jobs (search results), those a job token
   * reaches. Rows of jobs it does not reach are dropped under `strict`, and
   * kept and recorded under `audit`. Rows with no job are kept.
   */
  async keepReached<T>(caller: AuthUser | undefined, rows: T[], jobIdOf: (row: T) => string | null | undefined): Promise<T[]> {
    const reader = familyReader(caller);
    if (!reader || !caller?.project_id) return rows;
    const ids = [...new Set(rows.map(jobIdOf).filter((id): id is string => Boolean(id) && !isSelfOrBelow(reader, id!)))];
    if (ids.length === 0) return rows;
    const reached = new Set(
      (await this.jobs.reachFrom(reader, ids)).filter((reach) => reach.kin || reach.linked).map((reach) => reach.id),
    );
    const outside = new Set(ids.filter((id) => !reached.has(id)));
    if (outside.size === 0) return rows;
    const profile = await this.security.decide(FAMILY_SCOPE_RULE, {
      governing: 'project',
      projectId: caller.project_id,
      actor: caller,
      detail: { reader_job_id: reader, other_family_jobs_found: outside.size },
    });
    if (profile !== 'strict') return rows;
    return rows.filter((row) => {
      const id = jobIdOf(row);
      return !id || !outside.has(id);
    });
  }

  private async refuse(
    caller: AuthUser,
    reader: string,
    detail: Record<string, string>,
    what: string,
  ): Promise<void> {
    await this.security.gate(
      FAMILY_SCOPE_RULE,
      { governing: 'project', projectId: caller.project_id ?? null, actor: caller, detail: { reader_job_id: reader, ...detail } },
      `A job token reaches only its own job family and the jobs linked to it by a dependency: ${what}`,
    );
  }
}
