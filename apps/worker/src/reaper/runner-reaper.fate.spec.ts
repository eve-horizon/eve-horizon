import { describe, expect, it } from 'vitest';
import { runnerPodFate } from './runner-reaper.service.js';

/** What the runner reaper keeps and deletes, spares included (runner-pods.md, spares). */
const now = Date.parse('2026-12-02T12:00:00Z');
const grace = 120_000;
const old = new Date(now - 600_000).toISOString();
const statuses = new Map([['att-live', 'running'], ['att-done', 'succeeded']]);
const pod = (o: { phase?: string; attempt?: string; spare?: boolean; created?: string }) => ({
  metadata: {
    name: 'p', creationTimestamp: o.created ?? old,
    annotations: (o.attempt ? { 'eve.attempt_id': o.attempt } : {}) as Record<string, string>,
    labels: (o.spare ? { 'eve.horizon/spare': 'true' } : {}) as Record<string, string>,
  },
  status: { phase: o.phase ?? 'Running' },
});

describe('runnerPodFate', () => {
  it('keeps a young pod and deletes an ended one', () => {
    expect(runnerPodFate(pod({ created: new Date(now - 1000).toISOString() }), statuses, now, grace)).toBe('keep');
    expect(runnerPodFate(pod({ phase: 'Succeeded', attempt: 'att-live' }), statuses, now, grace)).toBe('delete');
  });

  it("keeps a running job's pod and deletes one whose attempt is over or unknown", () => {
    expect(runnerPodFate(pod({ attempt: 'att-live' }), statuses, now, grace)).toBe('keep');
    expect(runnerPodFate(pod({ attempt: 'att-done' }), statuses, now, grace)).toBe('delete');
    expect(runnerPodFate(pod({ attempt: 'att-missing' }), statuses, now, grace)).toBe('delete');
  });

  it('keeps an untaken spare, deletes an ended spare and a taken one whose attempt is over, and deletes orphans', () => {
    expect(runnerPodFate(pod({ spare: true }), statuses, now, grace)).toBe('keep');
    expect(runnerPodFate(pod({ spare: true, phase: 'Succeeded' }), statuses, now, grace)).toBe('delete');
    expect(runnerPodFate(pod({ spare: true, attempt: 'att-done' }), statuses, now, grace)).toBe('delete');
    expect(runnerPodFate(pod({}), statuses, now, grace)).toBe('delete');
  });

  it('deletes an untaken spare long past its idle life (one that never started, say)', () => {
    const overdue = { ...pod({ spare: true, phase: 'Pending', created: new Date(now - 2000_000).toISOString() }),
      spec: { containers: [{ env: [{ name: 'EVE_RUNNER_SPARE_IDLE_SECONDS', value: '900' }] }] } };
    expect(runnerPodFate(overdue, statuses, now, grace)).toBe('delete');
    const fresh = { ...overdue, metadata: { ...overdue.metadata, creationTimestamp: new Date(now - 1000_000).toISOString() } };
    expect(runnerPodFate(fresh, statuses, now, grace)).toBe('keep');
  });
});
