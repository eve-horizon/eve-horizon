import type { Db } from '../../client.js';

/** How a job stands to a reading job's family (rule jobs.family_scope). */
export interface JobReach {
  id: string;
  /** In the reader's family. */
  kin: boolean;
  /** Joined by a dependency, in either direction, to a job of the reader's family. */
  linked: boolean;
}

/**
 * Job families: what a job token reaches (rule jobs.family_scope). The
 * database gives every job its family on insert (trigger trg_job_family,
 * migration 00127): its parent's, else its creating job's, else its pipeline
 * run's, else its own id.
 */
export function jobFamilyQueries(db: Db) {
  return {
    /**
     * How each of `jobIds` stands to the family of job `readerJobId`. Ids of
     * jobs that do not exist are left out. A reader that does not exist has
     * no family, so it reaches nothing.
     */
    async reachFrom(readerJobId: string, jobIds: readonly string[]): Promise<JobReach[]> {
      if (jobIds.length === 0) return [];
      return db<JobReach[]>`
        SELECT
          t.id,
          COALESCE(t.family_id = r.family_id, false) AS kin,
          COALESCE(
            EXISTS (
              SELECT 1 FROM job_relations x JOIN jobs a ON a.id = x.job_id
              WHERE x.related_job_id = t.id AND a.family_id = r.family_id
            )
            OR EXISTS (
              SELECT 1 FROM job_relations x JOIN jobs b ON b.id = x.related_job_id
              WHERE x.job_id = t.id AND b.family_id = r.family_id
            ),
            false
          ) AS linked
        FROM jobs t
        LEFT JOIN jobs r ON r.id = ${readerJobId}
        WHERE t.id = ANY(${jobIds as string[]})
      `;
    },

    /** The family of a job, or null when there is no such job. */
    async familyOf(jobId: string): Promise<string | null> {
      const [row] = await db<{ family_id: string }[]>`
        SELECT family_id FROM jobs WHERE id = ${jobId}
      `;
      return row?.family_id ?? null;
    },

    /**
     * Whether pipeline run `runId` belongs to the family of job
     * `readerJobId` (one of its steps is in it), or null when there is no
     * such run.
     */
    async runReachedFrom(readerJobId: string, runId: string): Promise<boolean | null> {
      const [row] = await db<{ run_exists: boolean; reached: boolean }[]>`
        SELECT
          EXISTS (SELECT 1 FROM pipeline_runs WHERE id = ${runId}) AS run_exists,
          EXISTS (
            SELECT 1 FROM jobs step JOIN jobs r ON r.id = ${readerJobId}
            WHERE step.run_id = ${runId} AND step.family_id = r.family_id
          ) AS reached
      `;
      return row?.run_exists ? row.reached : null;
    },

    /** A job of the project's batch with this idempotency key, or null when there is none. */
    async jobOfBatch(projectId: string, idempotencyKey: string): Promise<string | null> {
      const [row] = await db<{ id: string }[]>`
        SELECT j.id FROM batch_jobs b JOIN jobs j ON j.batch_id = b.id
        WHERE b.project_id = ${projectId} AND b.idempotency_key = ${idempotencyKey}
        LIMIT 1
      `;
      return row?.id ?? null;
    },
  };
}
