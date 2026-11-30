import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createArgs, describe as describeJob, measure, parseArgs, percentile, stats } from '../job-start-latency.mjs';

const range = (n) => Array.from({ length: n }, (_, i) => i + 1);

describe('nearest-rank percentiles', () => {
  it('takes the value at rank ceil(p/100 * n)', () => {
    assert.equal(percentile(range(20), 95), 19);
    assert.equal(percentile(range(20), 50), 10);
    assert.equal(percentile(range(100), 95), 95);
    assert.equal(percentile(range(4), 50), 2, 'the lower middle value of an even n');
    assert.equal(percentile(range(10), 95), 10, 'with n < 20, p95 is the max');
  });

  it('handles one sample and none', () => {
    assert.equal(percentile([7], 95), 7);
    assert.equal(percentile([7], 1), 7);
    assert.equal(percentile([], 50), null);
  });
});

describe('stats', () => {
  it('sorts, ignores missing values and rounds the mean', () => {
    assert.deepEqual(stats([300, null, 100, 200, undefined, 250]), { n: 4, min: 100, p50: 200, p95: 300, max: 300, mean: 213 });
  });

  it('is all null with no samples', () => {
    assert.deepEqual(stats([]), { n: 0, min: null, p50: null, p95: null, max: null, mean: null });
  });
});

describe('measure', () => {
  const job = { id: 'job_1', created_at: '2026-01-01T00:00:00.000Z', ready_at: '2026-01-01T00:00:00.500Z', defer_until: null };
  const attempt = {
    attempt_number: 1,
    started_at: '2026-01-01T00:00:01.000Z',
    execution_started_at: '2026-01-01T00:00:04.250Z',
    runtime_meta: { backend: 'sandbox', pod_timing: { backend: 'sandbox', warm: true, ms: { total: 3000 } } },
  };

  it('splits ready -> execution start into the receipt terms', () => {
    const s = measure(job, attempt);
    assert.equal(s.start_ms, 3750);
    assert.equal(s.queue_wait_ms, 500);
    assert.equal(s.orchestrator_ms, 3250);
    assert.equal(s.start_ms, s.queue_wait_ms + s.orchestrator_ms);
    assert.equal(s.backend, 'sandbox');
    assert.equal(s.warm, true);
    assert.deepEqual(s.pod_timing, attempt.runtime_meta.pod_timing);
  });

  it('falls back to created_at when ready_at is null', () => {
    const s = measure({ ...job, ready_at: null }, attempt);
    assert.equal(s.start_ms, 4250);
    assert.equal(s.queue_wait_ms, 1000);
  });

  it('starts the queue wait at defer_until when it is later', () => {
    assert.equal(measure({ ...job, defer_until: '2026-01-01T00:00:00.800Z' }, attempt).queue_wait_ms, 200);
  });

  it('records a plain pod and its fallback without pod_timing', () => {
    const s = measure(job, { ...attempt, runtime_meta: { backend: 'pod', fallback: 'claim not Ready in 10s' } });
    assert.equal(s.backend, 'pod');
    assert.equal(s.fallback, 'claim not Ready in 10s');
    assert.equal(s.warm, null);
    assert.equal(s.pod_timing, null);
  });

  it('describes where a job stood', () => {
    assert.equal(describeJob(null), 'no status read');
    assert.equal(describeJob({ phase: 'ready', attempts: [] }), 'phase=ready, no attempt yet');
    assert.equal(
      describeJob({ phase: 'active', attempts: [{ attempt_number: 1, status: 'running', runtime_meta: { backend: 'pod' } }] }),
      'phase=active, attempt#1 running, backend=pod',
    );
    assert.equal(
      describeJob({ phase: 'active', attempts: [{ attempt_number: 1, status: 'running',
        runtime_meta: { backend: 'pod', pod_wait: { stage: 'unscheduled', reason: 'no node has room' } } }] }),
      'phase=active, attempt#1 running, backend=pod, pod unscheduled: no node has room',
    );
  });
});

describe('options and the create command', () => {
  it('has the documented defaults', () => {
    const o = parseArgs([]);
    assert.equal(o.cls, 'job');
    assert.equal(o.mode, 'sequential');
    assert.equal(o.count, 10);
    assert.equal(o.burstSize, 4);
    assert.equal(o.intervalS, 30);
    assert.equal(o.timeoutS, 360);
    assert.equal(o.keep, false);
    assert.equal(o.harness, null);
    assert.equal(o.model, null);
  });

  it('defaults a burst to one burst, and the model to the cheapest known', () => {
    assert.equal(parseArgs(['--mode', 'burst', '--burst-size=6']).count, 6);
    assert.equal(parseArgs(['--harness=claude']).model, 'haiku');
    assert.equal(parseArgs(['--harness=claude', '--model=sonnet']).model, 'sonnet');
    assert.equal(parseArgs(['--harness=codex']).model, null);
  });

  it('rejects bad input', () => {
    assert.throws(() => parseArgs(['--class=huge']), /--class/);
    assert.throws(() => parseArgs(['--mode=parallel']), /--mode/);
    assert.throws(() => parseArgs(['--count=0']), /--count/);
    assert.throws(() => parseArgs(['--toolchain=python']), /--class heavy/);
    assert.throws(() => parseArgs(['--nope']), /Unknown option/);
    assert.throws(() => parseArgs(['--project']), /needs a value/);
  });

  it('gives a plain job only the bench label', () => {
    const args = createArgs(parseArgs(['--project=proj_xxx']), 'sl-test', 1);
    assert.ok(args.includes('--labels=bench'));
    assert.ok(args.includes('--project=proj_xxx'));
    assert.ok(args.some((a) => a.startsWith('--title=bench start-latency sl-test job 1/10')));
    assert.ok(!args.some((a) => a.startsWith('--resource-class') || a.startsWith('--hint') || a.startsWith('--profile')));
    assert.equal(args.at(-1), '--json');
  });

  it('labels a chat job chat, and gives a heavy job its resource class and toolchain', () => {
    assert.ok(createArgs(parseArgs(['--class=chat']), 'sl-test', 1).includes('--labels=chat,bench'));
    const heavy = createArgs(parseArgs(['--class=heavy', '--toolchain=python']), 'sl-test', 2);
    assert.ok(heavy.includes('--resource-class=job.c1'));
    assert.ok(heavy.includes('--hint=toolchains=["python"]'));
  });
});
