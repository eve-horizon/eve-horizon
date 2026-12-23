import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Logger, UnauthorizedException } from '@nestjs/common';
import { RUNNER_RUNTIME_META_KEYS, type SecurityProfile } from '@eve/shared';
import { AttemptsRunnerController } from './attempts.runner.controller';
import { RunnerAttemptsService } from './runner-attempts.service';

/**
 * Runner routes take the attempt's own job token and are push-only. Job
 * shop-1 runs attempt att-a; att-b is another attempt (of job shop-2). The
 * token for att-a reaches att-a's routes only, and only while att-a runs.
 */
const m = vi.hoisted(() => ({
  liveness: {} as Record<string, { phase: string; running_attempt_id: string | null }>,
  jobs: {} as Record<string, Record<string, unknown>>,
  threads: {} as Record<string, { project_id: string | null }>,
  logs: [] as Array<{ attemptId: string; type: string; content: unknown }>,
  meta: [] as Array<{ attemptId: string; meta: Record<string, unknown> }>,
  metaOnce: new Set<string>(),
  events: [] as Array<Record<string, unknown>>,
  messages: [] as Array<Record<string, unknown>>,
  results: new Map<string, unknown>(),
}));

vi.mock('@eve/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@eve/db')>();
  return {
    ...actual,
    jobQueries: vi.fn(() => ({
      getTokenLiveness: vi.fn(async (id: string) => m.liveness[id] ?? null),
      findById: vi.fn(async (id: string) => m.jobs[id] ?? null),
      updateRuntimeMeta: vi.fn(async (attemptId: string, meta: Record<string, unknown>) => { m.meta.push({ attemptId, meta }); return {}; }),
      setRuntimeMetaOnce: vi.fn(async (attemptId: string, field: string, value: unknown) => {
        if (m.metaOnce.has(`${attemptId}:${field}`)) return false;
        m.metaOnce.add(`${attemptId}:${field}`);
        m.meta.push({ attemptId, meta: { [field]: value } });
        return true;
      }),
    })),
    executionLogQueries: vi.fn(() => ({
      appendLog: vi.fn(async (attemptId: string, type: string, content: unknown) => { m.logs.push({ attemptId, type, content }); }),
    })),
    eventQueries: vi.fn(() => ({ create: vi.fn(async (event: Record<string, unknown>) => { m.events.push(event); return event; }) })),
    threadQueries: vi.fn(() => ({ findById: vi.fn(async (id: string) => m.threads[id] ?? null) })),
    threadMessageQueries: vi.fn(() => ({ create: vi.fn(async (msg: Record<string, unknown>) => { m.messages.push(msg); return msg; }) })),
    runnerResultQueries: vi.fn(() => ({
      record: vi.fn(async (attemptId: string, result: unknown) => {
        if (m.results.has(attemptId)) return false;
        m.results.set(attemptId, result);
        return true;
      }),
      find: vi.fn(async (attemptId: string) => (m.results.has(attemptId) ? { result: m.results.get(attemptId), received_at: new Date() } : null)),
    })),
  };
});

const TOKENS: Record<string, Record<string, unknown>> = {
  'token-a': { type: 'job', job_id: 'shop-1', attempt_id: 'att-a', project_id: 'proj_shop', org_id: 'org_acme', user_id: 'user_alice' },
  'token-b': { type: 'job', job_id: 'shop-2', attempt_id: 'att-b', project_id: 'proj_shop', org_id: 'org_acme', user_id: 'user_alice' },
  'token-unbound': { type: 'job', job_id: 'shop-1', project_id: 'proj_shop', org_id: 'org_acme', user_id: 'user_alice' },
};

const issuer = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...issuer.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] };

function idToken(account: string, extra: Record<string, unknown> = {}): string {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const body = `${enc({ alg: 'RS256', kid: 'k1' })}.${enc({ iss: 'https://auth.openai.com', 'https://api.openai.com/auth': { chatgpt_account_id: account }, ...extra })}`;
  const signer = createSign('RSA-SHA256');
  signer.update(body);
  return `${body}.${signer.sign(issuer.privateKey).toString('base64url')}`;
}

/** An issuer-signed access token, as Codex holds it after a refresh. */
const accessToken = (account: string, refresh = '1') =>
  idToken(account, { exp: Math.floor(Date.now() / 1000) + 3600, jti: `at-${refresh}` });

function codexAuth(account: string, opts: { plainAccount?: string; refresh?: string; accessAccount?: string; apiKey?: string | null; opaqueAccess?: string } = {}): string {
  return Buffer.from(JSON.stringify({
    ...(opts.apiKey !== undefined ? { OPENAI_API_KEY: opts.apiKey } : {}),
    tokens: { access_token: opts.opaqueAccess ?? accessToken(opts.accessAccount ?? account, opts.refresh), refresh_token: 'rt',
      account_id: opts.plainAccount ?? account, id_token: idToken(account) },
  })).toString('base64');
}

let profiles: Record<string, SecurityProfile>;
let stored: { key: string; value: string; type: string; scope_type: 'org' | 'project' | 'user'; scope_id: string } | null;
const secrets = {
  resolveForJob: vi.fn(async () => (stored ? [stored] : [])),
  // SecretsService.mayJobWriteSecret: rule secrets.job_org_write for an org-scope write.
  mayJobWriteSecret: vi.fn(async (_caller: Record<string, unknown>, scope: string) => scope !== 'org' || profiles['secrets.job_org_write'] !== 'strict'),
  updateIfExists: vi.fn(async () => true),
  create: vi.fn(async () => ({})),
};

function controller() {
  const auth = {
    verifyJobToken: vi.fn((token: string) => {
      const payload = TOKENS[token];
      if (!payload) throw new UnauthorizedException('Invalid token');
      return payload;
    }),
  };
  const security = { decide: vi.fn(async (rule: string) => profiles[rule] ?? 'legacy') };
  const service = new RunnerAttemptsService(auth as never, (async () => []) as never, secrets as never, security as never, async () => jwks);
  return { controller: new AttemptsRunnerController(service), security };
}

beforeEach(() => {
  m.liveness = {
    'shop-1': { phase: 'active', running_attempt_id: 'att-a' },
    'shop-2': { phase: 'active', running_attempt_id: 'att-b' },
  };
  m.jobs = {
    'shop-1': { id: 'shop-1', project_id: 'proj_shop', parent_id: 'lead-1', assignee: 'reviewer', hints: { thread_id: 'thr_chat' } },
    'lead-1': { id: 'lead-1', project_id: 'proj_shop', hints: { coordination: { thread_id: 'thr_coord' } } },
    'shop-2': { id: 'shop-2', project_id: 'proj_shop', hints: {} },
  };
  m.threads = { thr_chat: { project_id: 'proj_shop' }, thr_coord: { project_id: 'proj_shop' }, thr_other: { project_id: 'proj_other' } };
  m.logs = []; m.meta = []; m.metaOnce = new Set(); m.events = []; m.messages = []; m.results = new Map();
  profiles = {};
  stored = { key: 'CODEX_AUTH_JSON_B64', value: codexAuth('acct_acme'), type: 'env_var', scope_type: 'org', scope_id: 'org_acme' };
  secrets.resolveForJob.mockClear(); secrets.updateIfExists.mockClear(); secrets.create.mockClear(); secrets.mayJobWriteSecret.mockClear();
});

describe('runner routes: the attempt token', () => {
  it("lets attempt A's token push only to attempt A", async () => {
    const { controller: c } = controller();
    await expect(c.appendLogs('shop-2', 'att-b', 'Bearer token-a', { entries: [{ type: 'log', content: {} }] }))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(c.pushResult('shop-2', 'att-b', 'Bearer token-a', { success: true, exit_code: 0 }))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(c.appendLogs('shop-1', 'att-b', 'Bearer token-a', { entries: [{ type: 'log', content: {} }] }))
      .rejects.toBeInstanceOf(ForbiddenException);
    expect(m.logs).toEqual([]);
    expect(m.results.size).toBe(0);

    await c.appendLogs('shop-1', 'att-a', 'Bearer token-a', { entries: [{ type: 'log', content: { line: 'ok' } }] });
    expect(m.logs).toEqual([{ attemptId: 'att-a', type: 'log', content: { line: 'ok' } }]);
  });

  it('refuses a job token not bound to an attempt, and no token at all', async () => {
    const { controller: c } = controller();
    await expect(c.appendLogs('shop-1', 'att-a', 'Bearer token-unbound', { entries: [] })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(c.appendLogs('shop-1', 'att-a', undefined, { entries: [] })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('stops working once attempt A has ended', async () => {
    const { controller: c } = controller();
    m.liveness['shop-1'] = { phase: 'active', running_attempt_id: null };
    await expect(c.appendLogs('shop-1', 'att-a', 'Bearer token-a', { entries: [{ type: 'log', content: {} }] }))
      .rejects.toBeInstanceOf(UnauthorizedException);
    await expect(c.pushResult('shop-1', 'att-a', 'Bearer token-a', { success: true, exit_code: 0 }))
      .rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('runner routes: the result', () => {
  it('takes one result per attempt', async () => {
    const { controller: c } = controller();
    await c.pushResult('shop-1', 'att-a', 'Bearer token-a', { success: true, exit_code: 0, result_text: 'done' });
    await expect(c.pushResult('shop-1', 'att-a', 'Bearer token-a', { success: false, exit_code: 1 }))
      .rejects.toBeInstanceOf(ConflictException);
    expect(m.results.get('att-a')).toMatchObject({ success: true, result_text: 'done' });
  });
});

describe('runner routes: pushed state', () => {
  it('writes only the runtime fields a runner reports', async () => {
    const { controller: c } = controller();
    await c.updateRuntimeMeta('shop-1', 'att-a', 'Bearer token-a', { meta: { resource_index_path: '.eve/resources/index.json' } });
    expect(m.meta).toEqual([{ attemptId: 'att-a', meta: { resource_index_path: '.eve/resources/index.json' } }]);
    await expect(c.updateRuntimeMeta('shop-1', 'att-a', 'Bearer token-a', { meta: { pod_name: 'eve-worker-0' } }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it("posts thread messages only to the job's own chat or coordination thread", async () => {
    const { controller: c } = controller();
    await c.createThreadMessage('shop-1', 'att-a', 'Bearer token-a', { thread_id: 'thr_coord', body: 'progress', actor_type: 'agent', actor_id: 'shop' });
    await c.createThreadMessage('shop-1', 'att-a', 'Bearer token-a', { thread_id: 'thr_chat', body: 'reply', actor_type: 'agent', actor_id: 'shop' });
    await expect(c.createThreadMessage('shop-1', 'att-a', 'Bearer token-a', { thread_id: 'thr_other', body: 'x', actor_type: 'agent', actor_id: 'shop' }))
      .rejects.toBeInstanceOf(ForbiddenException);
    expect(m.messages.map((msg) => [msg.thread_id, msg.job_id, msg.direction])).toEqual([
      ['thr_coord', 'shop-1', 'outbound'], ['thr_chat', 'shop-1', 'outbound'],
    ]);
  });

  it('records the self-check once per attempt; job code cannot overwrite it', async () => {
    const { controller: c } = controller();
    await c.updateRuntimeMeta('shop-1', 'att-a', 'Bearer token-a', { meta: { self_check: { mode: 'audit', metadata_server: 'open' } } });
    await expect(c.updateRuntimeMeta('shop-1', 'att-a', 'Bearer token-a', { meta: { self_check: { mode: 'audit', metadata_server: 'refused' } } }))
      .rejects.toBeInstanceOf(ConflictException);
    expect(m.meta.filter((entry) => 'self_check' in entry.meta).map((entry) => entry.meta.self_check))
      .toEqual([{ mode: 'audit', metadata_server: 'open' }]);
  });

  it("posts thread messages as the job's own agent, whatever actor the body names", async () => {
    const { controller: c } = controller();
    await c.createThreadMessage('shop-1', 'att-a', 'Bearer token-a', { thread_id: 'thr_coord', body: 'done', actor_type: 'system', actor_id: 'platform' });
    m.jobs['shop-1'] = { ...m.jobs['shop-1'], assignee: null };
    await c.createThreadMessage('shop-1', 'att-a', 'Bearer token-a', { thread_id: 'thr_chat', body: 'done', actor_type: 'agent', actor_id: 'someone_else' });
    expect(m.messages.map((msg) => [msg.actor_type, msg.actor_id])).toEqual([['agent', 'reviewer'], ['agent', 'shop-1']]);
  });

  it('emits only resource hydration events, for its own project', async () => {
    const { controller: c } = controller();
    await c.emitEvent('shop-1', 'att-a', 'Bearer token-a', { type: 'system.resource.hydration.completed', payload: { resolved_count: 1 } });
    await expect(c.emitEvent('shop-1', 'att-a', 'Bearer token-a', { type: 'runner.completed', payload: {} }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(m.events).toEqual([expect.objectContaining({ project_id: 'proj_shop', type: 'system.resource.hydration.completed' })]);
  });
});

describe('runner routes: the Codex credential write-back', () => {
  it('refuses an auth.json whose signed account differs, whatever its plain account_id says', async () => {
    const { controller: c } = controller();
    const forged = codexAuth('acct_other', { plainAccount: 'acct_acme', refresh: '2' });
    await expect(c.writeBackCredential('shop-1', 'att-a', 'Bearer token-a', { key: 'CODEX_AUTH_JSON_B64', value: forged }))
      .rejects.toBeInstanceOf(ConflictException);
    expect(secrets.updateIfExists).not.toHaveBeenCalled();
    expect(secrets.create).not.toHaveBeenCalled();
  });

  it("refuses an auth.json whose access token or plain account_id names another account, beside the stored account's id_token", async () => {
    const { controller: c } = controller();
    for (const forged of [
      codexAuth('acct_acme', { accessAccount: 'acct_other', refresh: '2' }),
      codexAuth('acct_acme', { plainAccount: 'acct_other', refresh: '2' }),
    ]) {
      await expect(c.writeBackCredential('shop-1', 'att-a', 'Bearer token-a', { key: 'CODEX_AUTH_JSON_B64', value: forged }))
        .rejects.toBeInstanceOf(ConflictException);
    }
    expect(secrets.updateIfExists).not.toHaveBeenCalled();
    expect(secrets.create).not.toHaveBeenCalled();
  });

  it('refuses an auth.json that changes the API key the stored one carries', async () => {
    const { controller: c } = controller();
    const swapped = codexAuth('acct_acme', { refresh: '2', apiKey: 'sk-other' });
    await expect(c.writeBackCredential('shop-1', 'att-a', 'Bearer token-a', { key: 'CODEX_AUTH_JSON_B64', value: swapped }))
      .rejects.toBeInstanceOf(ConflictException);
    expect(secrets.updateIfExists).not.toHaveBeenCalled();
  });

  it('refuses any other key', async () => {
    const { controller: c } = controller();
    await expect(c.writeBackCredential('shop-1', 'att-a', 'Bearer token-a', { key: 'GITHUB_TOKEN', value: 'x' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it("writes a refreshed auth.json to the secret's own scope under audit, and records an org write", async () => {
    profiles = { 'secrets.job_org_write': 'audit' };
    const { controller: c } = controller();
    const refreshed = codexAuth('acct_acme', { refresh: '2' });
    await c.writeBackCredential('shop-1', 'att-a', 'Bearer token-a', { key: 'CODEX_AUTH_JSON_B64', value: refreshed });
    expect(secrets.updateIfExists).toHaveBeenCalledWith('org', 'org_acme', 'CODEX_AUTH_JSON_B64', refreshed);
    expect(secrets.mayJobWriteSecret).toHaveBeenCalledWith(
      expect.objectContaining({ is_job_token: true, job_id: 'shop-1', project_id: 'proj_shop' }), 'org', 'CODEX_AUTH_JSON_B64');
  });

  it('writes back an auth.json whose access token is not a JWT, on its signed id_token', async () => {
    profiles = { 'secrets.job_org_write': 'audit' };
    const { controller: c } = controller();
    const refreshed = codexAuth('acct_acme', { opaqueAccess: 'at-opaque-2' });
    await c.writeBackCredential('shop-1', 'att-a', 'Bearer token-a', { key: 'CODEX_AUTH_JSON_B64', value: refreshed });
    expect(secrets.updateIfExists).toHaveBeenCalledWith('org', 'org_acme', 'CODEX_AUTH_JSON_B64', refreshed);
  });

  it('writes it to project scope only under strict', async () => {
    profiles = { 'secrets.job_org_write': 'strict' };
    const { controller: c } = controller();
    const refreshed = codexAuth('acct_acme', { refresh: '2' });
    await c.writeBackCredential('shop-1', 'att-a', 'Bearer token-a', { key: 'CODEX_AUTH_JSON_B64', value: refreshed });
    expect(secrets.updateIfExists).not.toHaveBeenCalledWith('org', expect.anything(), expect.anything(), expect.anything());
    expect(secrets.create).toHaveBeenCalledWith('project', 'proj_shop', expect.objectContaining({ key: 'CODEX_AUTH_JSON_B64', value: refreshed }));
  });
});

describe('runner routes: findings for rules the runner applies', () => {
  it('records a finding for an allowed rule as the job, and refuses any other rule', async () => {
    const { controller: c, security } = controller();
    await c.emitEvent('shop-1', 'att-a', 'Bearer token-a', { type: 'security.finding', payload: { rule: 'harness.checkout_settings', detail: { settings: 'model' } } });
    expect(security.decide).toHaveBeenCalledWith('harness.checkout_settings', expect.objectContaining({
      projectId: 'proj_shop', governing: 'project', detail: expect.objectContaining({ settings: 'model', job_id: 'shop-1' }),
    }));
    await expect(c.emitEvent('shop-1', 'att-a', 'Bearer token-a', { type: 'security.finding', payload: { rule: 'secrets.value_read', detail: {} } }))
      .rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('runner routes: a job that keeps its lifecycle only (hints.log)', () => {
  const SECRET = 'the-private-words';
  beforeEach(() => {
    m.jobs['shop-1'].hints = { thread_id: 'thr_chat', log: 'lifecycle' };
  });

  it('drops the content of log rows an older runner, or job code with its token, sends', async () => {
    const { controller: c } = controller();
    await c.appendLogs('shop-1', 'att-a', 'Bearer token-a', { entries: [
      { type: 'event', content: { seq: 3, kind: 'tool_use', tool: 'Read', raw: { input: SECRET } } },
      { type: 'system_error', content: { content: SECRET } },
      { type: 'new_kind_of_row', content: { text: SECRET } },
    ] });
    expect(m.logs.map(({ type, content }) => ({ type, content }))).toEqual([
      { type: 'event', content: { kind: 'tool_use', tool: 'Read', raw: {} } },
      { type: 'system_error', content: {} },
      { type: 'event', content: {} },
    ]);
  });

  it('keeps the outcome, usage, eve.status and number of commits of a result, and drops the rest', async () => {
    const { controller: c } = controller();
    const words = Buffer.from('the private words...').toString('hex');
    await c.pushResult('shop-1', 'att-a', 'Bearer token-a', {
      success: false, exit_code: 1, error: SECRET, result_text: SECRET, stdout: SECRET, stderr: SECRET, token_input: 11, token_output: 7,
      result_json: { eve: { status: 'failed', summary: SECRET } },
      // Forty hex digits are a commit id to look at, and can spell twenty letters.
      git: { resolved_sha: words, pushed: true, commits: [words, words] },
    });
    expect(m.results.get('att-a')).toEqual({
      success: false, exit_code: 1, error: 'job_failed: The job failed', token_input: 11, token_output: 7, result_json: { eve: { status: 'failed' } },
      git: { pushed: true, commit_count: 2 },
    });
  });

  it('keeps of a hydration event its counts, of a finding its rule, and of runtime_meta its flags and fixed names', async () => {
    const { controller: c, security } = controller();
    const failed = { resolved_count: 2, missing_optional_count: 0, failed_required_count: 1, resources: [{ uri: SECRET }], [SECRET]: SECRET };
    await c.emitEvent('shop-1', 'att-a', 'Bearer token-a', { type: 'system.resource.hydration.failed', payload: failed });
    expect(m.events[0].payload_json).toEqual({ resolved_count: 2, missing_optional_count: 0, failed_required_count: 1, job_id: 'shop-1', attempt_id: 'att-a' });

    await c.emitEvent('shop-1', 'att-a', 'Bearer token-a', {
      type: 'security.finding', payload: { rule: 'harness.checkout_settings', detail: { path: SECRET, [SECRET]: 1 } },
    });
    const [rule, recorded] = security.decide.mock.calls[0] as unknown as [string, { detail: object }];
    expect([rule, recorded.detail]).toEqual(['harness.checkout_settings', { job_id: 'shop-1', attempt_id: 'att-a' }]);

    await c.updateRuntimeMeta('shop-1', 'att-a', 'Bearer token-a', { meta: {
      self_check: { mode: 'audit', metadata_reachable: true, note: SECRET }, resource_hydration: failed, resource_index_path: SECRET, browser: { version: SECRET },
    } });
    expect(m.meta.map((entry) => entry.meta)).toEqual([
      { self_check: { mode: 'audit', metadata_reachable: true } },
      { resource_hydration: { resolved_count: 2, missing_optional_count: 0, failed_required_count: 1 } },
    ]);
  });

  const credentialWritten = () => {
    const [created, updated] = [secrets.create.mock.calls, secrets.updateIfExists.mock.calls] as unknown as [unknown[][], unknown[][]];
    const values = [...created.map((call) => (call[2] as { value: string }).value), ...updated.map((call) => call[3] as string)];
    return values.map((value) => JSON.parse(Buffer.from(value, 'base64').toString()));
  };

  it('takes the tokens of a refreshed credential and nothing else in the file', async () => {
    const { controller: c } = controller();
    const file = JSON.parse(Buffer.from(codexAuth('acct_acme', { refresh: '2' }), 'base64').toString());
    const sent = { ...file, tokens: { ...file.tokens, refresh_token: 'rt-2', note: SECRET }, last_refresh: SECRET, [SECRET]: SECRET };
    await c.writeBackCredential('shop-1', 'att-a', 'Bearer token-a', { key: 'CODEX_AUTH_JSON_B64', value: Buffer.from(JSON.stringify(sent)).toString('base64') });
    expect(credentialWritten()).toEqual([{ tokens: { ...file.tokens, refresh_token: 'rt-2' }, last_refresh: expect.stringMatching(/^20\d\d-/) }]);
  });

  it('logs no words of a credential it refuses', async () => {
    const { controller: c } = controller();
    const logged: string[] = [];
    vi.spyOn(Logger.prototype, 'warn').mockImplementation((message) => { logged.push(String(message)); });
    const [header, ...rest] = idToken('acct_acme').split('.');
    const forged = [Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(header, 'base64url').toString()), kid: SECRET })).toString('base64url'), ...rest].join('.');
    const value = Buffer.from(JSON.stringify({ tokens: { id_token: forged } })).toString('base64');
    await expect(c.writeBackCredential('shop-1', 'att-a', 'Bearer token-a', { key: 'CODEX_AUTH_JSON_B64', value })).rejects.toBeInstanceOf(ConflictException);
    expect(logged).toEqual(['Refused Codex write-back for job shop-1: its account could not be verified']);
    vi.restoreAllMocks();
  });

  /**
   * Job code holds the runner's token and can call every route the runner
   * can. Every route takes these bodies from a job without the setting; from
   * this one nothing of the text may be stored, as a value or as a key.
   */
  it('stores no text that job code posts to any runner route', async () => {
    const { controller: c, security } = controller();
    const text = { [SECRET]: SECRET, name: SECRET, nested: { [SECRET]: [SECRET] } };
    const everyField = Object.fromEntries([
      'seq', 'ts', 'kind', 'tool', 'hitl', 'error', 'raw', 'type', 'provider', 'model', 'source', 'status', 'usage', 'event', 'harness', 'secret_key',
      'scope_type', 'scope_id', 'currency', 'estimated_total', 'phase', 'action', 'code', 'error_code', 'toolchain', 'image', 'stream', 'timestamp', SECRET,
    ].map((key) => [key, SECRET]));
    const rowTypes = [
      'event', 'llm.call', 'status', 'warning', 'error', 'output', 'system', 'budget.summary', 'budget.exceeded', 'claude_auth_selected', 'claude_auth_failed',
      'codex_auth_selected', 'system_error', 'spawn_error', 'parse_error', 'lifecycle_harness_start', 'lifecycle_harness_end', 'lifecycle_runner_log', SECRET,
    ];
    const credential = JSON.parse(Buffer.from(codexAuth('acct_acme', { refresh: '2' }), 'base64').toString());
    const bodies: Record<string, unknown[]> = {
      appendLogs: [{ entries: rowTypes.map((type) => ({ type, content: { ...everyField, meta: { ...everyField, ...text, ms: { [SECRET]: 1 }, pod_name: SECRET, hook_name: SECRET } } })) }],
      emitEvent: [
        ...['started', 'completed', 'failed'].map((stage) => ({ type: `system.resource.hydration.${stage}`, payload: { ...text, resolved_count: SECRET } })),
        { type: 'security.finding', payload: { rule: 'harness.checkout_settings', detail: text } },
      ],
      updateRuntimeMeta: [
        { meta: { self_check: text } },
        ...RUNNER_RUNTIME_META_KEYS.filter((key) => key !== 'self_check').flatMap((key) => [text, SECRET, [SECRET]].map((value) => ({ meta: { [key]: value } }))),
      ],
      createThreadMessage: [{ thread_id: 'thr_coord', body: SECRET }, { thread_id: 'thr_chat', body: SECRET, chat_progress: true }],
      writeBackCredential: [{ key: 'CODEX_AUTH_JSON_B64', value: Buffer.from(JSON.stringify({ ...credential, ...text })).toString('base64') }],
      pushResult: [{
        success: true, exit_code: 0, error: SECRET, error_code: SECRET, result_text: SECRET, stdout: SECRET, stderr: SECRET, ...text,
        result_json: { ...text, eve: { status: 'success', summary: SECRET, wait: { wake_on: [SECRET] } } },
        git: { resolved_ref: SECRET, resolved_sha: SECRET, resolved_branch: SECRET, commits: [SECRET], ...text },
      }],
    };
    const routes = Object.getOwnPropertyNames(AttemptsRunnerController.prototype).filter((name) => name !== 'constructor');
    expect(Object.keys(bodies).sort(), 'every runner route, a new one included').toEqual([...routes].sort());

    for (const route of routes) {
      for (const body of bodies[route]) {
        const sent = (c as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[route]('shop-1', 'att-a', 'Bearer token-a', body);
        if (route === 'createThreadMessage') await expect(sent).rejects.toBeInstanceOf(ForbiddenException);
        else await sent;
      }
    }
    expect([m.logs.length, m.events.length, m.results.size, credentialWritten().length]).toEqual([rowTypes.length, 3, 1, 1]);
    expect(security.decide).toHaveBeenCalledTimes(1);
    for (const stored of [m.logs, m.events, m.meta, m.messages, [...m.results], security.decide.mock.calls, credentialWritten()]) {
      expect(JSON.stringify(stored)).not.toContain(SECRET);
    }
  });

  it('posts no message, neither to the coordination thread nor to chat', async () => {
    const { controller: c } = controller();
    await expect(c.createThreadMessage('shop-1', 'att-a', 'Bearer token-a', { thread_id: 'thr_coord', body: SECRET }))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(c.createThreadMessage('shop-1', 'att-a', 'Bearer token-a', { thread_id: 'thr_chat', body: SECRET, chat_progress: true }))
      .rejects.toBeInstanceOf(ForbiddenException);
    expect(m.messages).toEqual([]);
  });
});
