import { Inject, Injectable } from '@nestjs/common';
import { jobQueries, pipelineRunQueries, type Db } from '@eve/db';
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

/** The job a coordination thread belongs to (`coord:job:<id>`), if it is one. */
function coordinationJobOf(threadKey: string | null | undefined): string | null {
  const match = /^coord:job:(.+)$/.exec(threadKey ?? '');
  return match ? match[1] : null;
}

/**
 * Rule jobs.family_scope (project, rule set 5). Every job has a family, set
 * when it is written (migration 00127): a job under a parent is in its
 * parent's family, a job a job token creates is in its creator's, a pipeline
 * run's steps share their run's, and any other job starts its own.
 *
 * A job token acts on, and reads everything about, the jobs and pipeline
 * runs of its own family. A job linked to its family by a dependency it may
 * only read: that job's record, result and attachments (routes marked
 * `@LinkedJobRead`), with GET or HEAD. A coordination thread belongs to its
 * job's family. Anything else in its project is allowed and recorded under
 * `audit`, and refused with 403 under `strict`. Its project job and run lists
 * show only its family under `strict`, and a workflow it invokes may not ask
 * for a permission it does not hold.
 */
@Injectable()
export class JobFamilyService {
  private readonly jobs: ReturnType<typeof jobQueries>;
  private readonly runs: ReturnType<typeof pipelineRunQueries>;

  constructor(
    @Inject('DB') db: Db,
    private readonly security: SecurityService,
  ) {
    this.jobs = jobQueries(db);
    this.runs = pipelineRunQueries(db);
  }

  /**
   * Hold a route to the caller's family: the job (`:job_id`) and the
   * pipeline run (`:runId`) it names, whatever the method. `linkedRead`
   * marks a route that reads only the job's own record, result or
   * attachments, which a linked job may serve to a GET or HEAD.
   */
  async holdRoute(
    caller: AuthUser,
    request: { method?: string; params?: Record<string, string> },
    linkedRead = false,
  ): Promise<void> {
    if (!familyReader(caller)) return;
    const params = request.params ?? {};
    const reading = linkedRead && ['GET', 'HEAD'].includes((request.method ?? '').toUpperCase());
    if (params.job_id) {
      if (reading) await this.holdJob(caller, params.job_id);
      else await this.holdKin(caller, params.job_id, 'act on');
    }
    if (params.runId) await this.holdRun(caller, params.runId);
  }

  /**
   * Hold a job token to a job it may read: one of its family, or one linked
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
   * Hold a job token to a job of its own family: to act on it, add a job
   * under it or retry its work. A link by dependency is not enough.
   */
  async holdKin(caller: AuthUser | undefined, jobId: string, doing: string): Promise<void> {
    const reader = familyReader(caller);
    if (!reader || isSelfOrBelow(reader, jobId)) return;
    const [reach] = await this.jobs.reachFrom(reader, [jobId]);
    if (!reach || reach.kin) return;
    const linked = reach.linked
      ? ' (a job linked by a dependency may only be read: its record, result and attachments)'
      : '';
    await this.refuse(caller!, reader, { job_id: jobId }, `job ${reader} may not ${doing} job ${jobId}, outside its family${linked}`);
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
   * Hold a job token superseding its project's active run with this dedupe
   * key (which cancels that run) to its family's runs.
   */
  async holdSupersede(caller: AuthUser | undefined, dedupeKey: string | undefined): Promise<void> {
    if (!familyReader(caller) || !dedupeKey || !caller!.project_id) return;
    const run = await this.runs.findActiveRunByDedupeKey(dedupeKey, caller!.project_id);
    if (run) await this.holdRun(caller, run.id);
  }

  /** Hold a job token replaying a batch by its idempotency key to its family's batches. */
  async holdBatchReplay(caller: AuthUser | undefined, projectId: string, idempotencyKey: string | null | undefined): Promise<void> {
    if (!familyReader(caller) || !idempotencyKey) return;
    const jobId = await this.jobs.jobOfBatch(projectId, idempotencyKey);
    if (jobId) await this.holdKin(caller, jobId, 'replay the batch of');
  }

  /**
   * Hold a job token to a thread: a coordination thread (`coord:job:<id>`)
   * belongs to its job's family. Other threads (chat, app conversations) are
   * shared by the project's jobs and are not held.
   */
  async holdThread(caller: AuthUser | undefined, thread: { key?: string | null }): Promise<void> {
    const coordinated = coordinationJobOf(thread.key);
    if (coordinated) await this.holdKin(caller, coordinated, 'use the coordination thread of');
  }

  /** Of threads, those a job token may use: coordination threads of other families are dropped under `strict`. */
  keepThreads<T extends { key?: string | null }>(caller: AuthUser | undefined, threads: T[]): Promise<T[]> {
    return this.keepReached(caller, threads, (thread) => coordinationJobOf(thread.key), 'family');
  }

  /**
   * Hold a job token to asking only for permissions it holds itself: the
   * permissions a workflow invocation asks for its step tokens may not reach
   * further than the job that invoked it, `jobs:admin` included. Permissions
   * the manifest declares are the project's choice and are judged against the
   * actor user as before.
   */
  async holdGrant(caller: AuthUser | undefined, permissions: readonly string[] | null | undefined, what: string): Promise<void> {
    const reader = familyReader(caller);
    if (!reader || !permissions?.length) return;
    const held = new Set(caller!.permissions ?? []);
    const beyond = [...new Set(permissions.filter((permission) => !held.has(permission)))].sort();
    if (beyond.length === 0) return;
    await this.refuse(caller!, reader, { permissions: beyond.join(',') }, `${what} may not carry ${beyond.join(', ')}, which job ${reader}'s token does not hold`);
  }

  /**
   * A project list (jobs, pipeline runs) as a job token may see it. Under
   * `strict` the query runs for its family alone, in SQL, so pages stay full.
   * Otherwise it runs whole, and a list holding other families' rows is
   * recorded under `audit`. The token's own project governs: the guard
   * holds a job token to it, whether the route named it by id or slug.
   */
  async listWithin<T extends { family_id?: string | null }>(
    caller: AuthUser | undefined,
    projectId: string,
    query: (familyId: string | undefined) => Promise<T[]>,
  ): Promise<T[]> {
    const reader = familyReader(caller);
    if (!reader) return query(undefined);
    // A reader with no row has no family: its own id matches nothing it should not.
    const family = (await this.jobs.familyOf(reader)) ?? reader;
    const governing = caller!.project_id ?? projectId;
    if ((await this.security.effectiveProfile({ projectId: governing }, 'project', FAMILY_SCOPE_RULE)) === 'strict') {
      return query(family);
    }
    const rows = await query(undefined);
    const others = rows.filter((row) => row.family_id !== family).length;
    if (others > 0) {
      await this.security.decide(FAMILY_SCOPE_RULE, {
        governing: 'project',
        projectId: governing,
        actor: caller,
        detail: { reader_job_id: reader, other_family_rows_listed: others },
      });
    }
    return rows;
  }

  /**
   * Of rows that may belong to jobs (search results, org job lists, threads),
   * those a job token may read (`reach: 'read'`: its family and linked jobs)
   * or use (`'family'`: its family only). Rows of other jobs are dropped under
   * `strict`, and kept and recorded under `audit`. Rows with no job are kept.
   */
  async keepReached<T>(
    caller: AuthUser | undefined,
    rows: T[],
    jobIdOf: (row: T) => string | null | undefined,
    reach: 'read' | 'family' = 'read',
  ): Promise<T[]> {
    const reader = familyReader(caller);
    if (!reader || !caller?.project_id) return rows;
    const ids = [...new Set(rows.map(jobIdOf).filter((id): id is string => Boolean(id) && !isSelfOrBelow(reader, id!)))];
    if (ids.length === 0) return rows;
    const reached = new Set(
      (await this.jobs.reachFrom(reader, ids))
        .filter((job) => job.kin || (reach === 'read' && job.linked))
        .map((job) => job.id),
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
      `A job token reaches only its own job family, and reads the jobs linked to it by a dependency: ${what}`,
    );
  }
}
