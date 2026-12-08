-- 00127_job_families.sql
-- Job families: the jobs a job token reaches (rule jobs.family_scope).
--
-- Every job is given a family when it is written, and keeps it:
--
--   * a job under a parent is in its parent's family;
--   * a job a job token creates with no parent (a new root job, a batch's
--     nodes, a workflow run's root, a pipeline run's steps) is in the family
--     of the job that created it, which created_by_job_id records;
--   * otherwise a step of a pipeline run is in its run's family (family_id is
--     the run id), and any other job starts its own (family_id is its id).
--
-- A BEFORE INSERT trigger decides the family, so every path that writes a job
-- (the API, batches, workflows, pipelines, sync) gets the same answer and no
-- caller can choose one: a family_id given with the row is replaced.
--
-- Existing jobs are backfilled from what their rows record: the run of their
-- tree's root, else their tree's root (job ids are hierarchical, so the root
-- is the id before the first dot). Which job created an existing job was
-- never recorded, so it is not inferred.
--
-- created_by_job_id has no foreign key: it is provenance, and deleting the
-- creating job must not touch the jobs it created.
--
-- Rollback: a release without families ignores both columns. Its INSERTs name
-- neither, and the trigger still fills family_id, so NOT NULL holds.

-- The trigger and the backfill lock jobs: do not queue behind a long
-- transaction holding it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS created_by_job_id VARCHAR(64);
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS family_id VARCHAR(64);

COMMENT ON COLUMN jobs.created_by_job_id IS 'The job whose token created this job, if any (provenance; no foreign key)';
COMMENT ON COLUMN jobs.family_id IS 'The job family: its parent''s, else its creating job''s, else its pipeline run''s, else its own id. Set on insert by trg_job_family; a job token reaches only its family (rule jobs.family_scope)';

CREATE OR REPLACE FUNCTION eve_job_family() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.family_id := COALESCE(
    (SELECT parent.family_id FROM jobs parent WHERE parent.id = NEW.parent_id),
    (SELECT creator.family_id FROM jobs creator WHERE creator.id = NEW.created_by_job_id),
    NEW.run_id,
    NEW.id
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_job_family ON jobs;
CREATE TRIGGER trg_job_family
  BEFORE INSERT ON jobs
  FOR EACH ROW
  EXECUTE FUNCTION eve_job_family();

UPDATE jobs AS j
SET family_id = COALESCE(
  (SELECT root.run_id FROM jobs root WHERE root.id = split_part(j.id, '.', 1)),
  split_part(j.id, '.', 1)
)
WHERE j.family_id IS NULL;

ALTER TABLE jobs ALTER COLUMN family_id SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_jobs_family ON jobs (family_id);
