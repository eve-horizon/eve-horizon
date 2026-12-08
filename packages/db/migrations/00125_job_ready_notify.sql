-- 00125_job_ready_notify.sql
-- Wake the orchestrator when a job can be claimed. Until now it found new
-- work only by polling every ORCH_LOOP_INTERVAL_MS, so a job that became
-- ready waited up to one interval before it was claimed. A trigger on jobs
-- now sends NOTIFY on channel eve_job_ready, with a job id as the payload:
--
--   * when a job is inserted in phase 'ready', when an update moves a job
--     into 'ready' (release, requeue, recovery, staged promotion), or when an
--     update clears or brings forward the defer_until of a job in 'ready':
--     whenever the job is ready now and was not before;
--   * when a job reaches 'done' or 'cancelled', once for each 'ready' job it
--     was blocking (relation types blocks, conditional_blocks and waits_for,
--     as the ready-job queries read them), since those can become claimable
--     with no write to their own row.
--
-- A job deferred into the future sends nothing; the poll finds it once
-- defer_until passes. A notification only says that a job may be claimable:
-- the ready-job queries still decide. Postgres delivers it when the
-- transaction commits, so the listener sees the committed row, and a
-- transaction that rolls back sends nothing.
--
-- The orchestrator keeps polling as the fallback, for the paths no trigger
-- covers (a deferred job's time arriving, a relation row deleted, the retry
-- attempt of a rejected review, a budget cap raised) and for anything sent
-- while its listening connection was down.
--
-- Rollback: a release without the listener ignores the channel. A NOTIFY no
-- session listens for is discarded, so the trigger can stay.

-- The triggers lock jobs: do not queue behind a long transaction holding it.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION eve_notify_job_ready() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.phase = 'ready' THEN
    IF (NEW.defer_until IS NULL OR NEW.defer_until <= NOW())
       AND (
         TG_OP = 'INSERT'
         OR OLD.phase IS DISTINCT FROM 'ready'
         OR (OLD.defer_until IS NOT NULL AND OLD.defer_until > NOW())
       ) THEN
      PERFORM pg_notify('eve_job_ready', NEW.id);
    END IF;
  ELSIF TG_OP = 'UPDATE'
        AND NEW.phase IN ('done', 'cancelled')
        AND OLD.phase NOT IN ('done', 'cancelled') THEN
    PERFORM pg_notify('eve_job_ready', dependent.id)
    FROM job_relations r
    JOIN jobs dependent ON dependent.id = r.job_id
    WHERE r.related_job_id = NEW.id
      AND r.relation_type IN ('blocks', 'conditional_blocks', 'waits_for')
      AND dependent.phase = 'ready';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notify_job_ready_insert ON jobs;
CREATE TRIGGER trg_notify_job_ready_insert
  AFTER INSERT ON jobs
  FOR EACH ROW
  WHEN (NEW.phase = 'ready')
  EXECUTE FUNCTION eve_notify_job_ready();

DROP TRIGGER IF EXISTS trg_notify_job_ready_update ON jobs;
CREATE TRIGGER trg_notify_job_ready_update
  AFTER UPDATE OF phase, defer_until ON jobs
  FOR EACH ROW
  WHEN (
    OLD.phase IS DISTINCT FROM NEW.phase
    OR OLD.defer_until IS DISTINCT FROM NEW.defer_until
  )
  EXECUTE FUNCTION eve_notify_job_ready();
