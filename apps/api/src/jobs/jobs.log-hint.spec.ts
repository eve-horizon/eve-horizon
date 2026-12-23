import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { AttemptsService } from '../attempts/attempts.service.js';
import { JobBatchService } from './job-batch.service.js';
import { JobsService } from './jobs.service.js';

/**
 * `hints.log` decides whether a job's log keeps content. A workflow in the
 * synced manifest sets it; no request can set, change or remove it.
 */
const SECRET = 'the-private-words';
const JOB = { id: 'letters-1.1', project_id: 'proj_letters', phase: 'ready', review_required: 'none', actor_user_id: null, step_name: 'sort' };

/** A DB that records what is written and holds one job, with these hints. */
function dbWith(hints: Record<string, unknown>) {
  const written: Array<{ sql: string; values: unknown[] }> = [];
  const query = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?');
    if (/^\s*(INSERT|UPDATE)/.test(sql)) { written.push({ sql, values }); return [{ id: 'updated' }]; }
    if (/FOR UPDATE/.test(sql)) return [JOB];
    return /FROM job_attempts a JOIN jobs j/.test(sql) ? [{ hints }] : [];
  };
  const db = Object.assign(query, { json: (value: unknown) => value, begin: async (work: (tx: unknown) => unknown) => work(db) });
  return { db: db as never, written };
}

function jobsService(hints: Record<string, unknown>) {
  const { db, written } = dbWith(hints);
  const service = new JobsService(db, {} as never, {} as never, {} as never, {} as never);
  Object.assign(service as object, { jobs: { findById: vi.fn(async () => ({ ...JOB, hints })) }, lockJudgedActor: vi.fn(), toJobResponse: (row: unknown) => row });
  const storedHints = () => written.flatMap(({ sql, values }) => (/hints = \?/.test(sql) ? [values[sql.split('?').findIndex((part) => /hints = $/.test(part))]] : []));
  return { service, storedHints };
}

describe('hints.log on job requests', () => {
  it('cannot be set when a job is created', async () => {
    const { service } = jobsService({});
    for (const log of ['lifecycle', 'full', null]) {
      await expect(service.create('proj_letters', { description: 'Sort', hints: { log } } as never)).rejects.toThrow(/hints\.log is set by a workflow/);
    }
  });

  it('is refused on a node of a job batch', async () => {
    const batch = new JobBatchService(dbWith({}).db);
    const { errors } = await batch.validateBatch('proj_letters', {
      nodes: [{ key: 'a', title: 'A', hints: { log: 'lifecycle' } }, { key: 'b', title: 'B', hints: {} }], dependencies: [],
    } as never);
    expect(errors).toEqual([expect.objectContaining({ code: 'batch_hint_refused', node_key: 'a', field: 'hints.log' })]);
  });

  it('survives a PATCH that replaces the hints, whether the request leaves it out or repeats it', async () => {
    for (const hints of [{ worker_type: 'x' }, { worker_type: 'x', log: 'lifecycle' }]) {
      const { service, storedHints } = jobsService({ log: 'lifecycle', worker_type: 'y' });
      await service.update('letters-1.1', { hints } as never);
      expect(storedHints()).toEqual([{ worker_type: 'x', log: 'lifecycle' }]);
    }
  });

  it('cannot be changed, removed or added by a PATCH', async () => {
    const quiet = jobsService({ log: 'lifecycle' });
    await expect(quiet.service.update('letters-1.1', { hints: { log: 'full' } } as never)).rejects.toBeInstanceOf(BadRequestException);
    await expect(quiet.service.update('letters-1.1', { hints: { log: null } } as never)).rejects.toBeInstanceOf(BadRequestException);
    const full = jobsService({});
    await expect(full.service.update('letters-1.1', { hints: { log: 'lifecycle' } } as never)).rejects.toBeInstanceOf(BadRequestException);
    expect([...quiet.storedHints(), ...full.storedHints()]).toEqual([]);
  });

  it('leaves the hints of any other job as the PATCH gives them', async () => {
    const { service, storedHints } = jobsService({ worker_type: 'y' });
    await service.update('letters-1.1', { hints: { worker_type: 'x' } } as never);
    expect(storedHints()).toEqual([{ worker_type: 'x' }]);
  });
});

describe('hints.log on the internal attempt routes', () => {
  const ATTEMPT = '00000000-0000-0000-0000-00000000000c';
  const written = async (hints: Record<string, unknown>) => {
    const { db, written: rows } = dbWith(hints);
    const service = new AttemptsService(db);
    await service.appendLog(ATTEMPT, 'system_error', { content: SECRET });
    await service.updateAttemptInternal(ATTEMPT, { status: 'succeeded', result_summary: SECRET, result_json: { eve: { status: 'success', summary: SECRET } } });
    return JSON.stringify(rows.map((row) => row.values));
  };

  it('drops the content of a log row and a result', async () => {
    const kept = await written({ log: 'lifecycle' });
    expect(kept).not.toContain(SECRET);
    expect(kept).toContain('{"eve":{"status":"success"}}');
    expect(await written({})).toContain(SECRET);
  });
});
