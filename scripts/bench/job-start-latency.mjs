#!/usr/bin/env node
// Start-latency bench for agent jobs.
//
// Creates real agent jobs through the signed-in `eve` CLI and measures, for
// each, the time from the job becoming ready to its attempt's
// `execution_started_at` (the moment the runner accepted the job):
//
//   start_ms        = execution_started_at - ready_at (created_at when ready_at is null)
//   queue_wait_ms   = claimed_at - max(ready_at ?? created_at, defer_until)
//   orchestrator_ms = execution_started_at - claimed_at
//
// claimed_at is the attempt's `started_at`. The last two are the receipt's
// phases, computed as packages/shared/src/pricing/receipt/assemble-attempt-receipt.ts
// does; the bench computes them itself because a receipt is written only when
// the attempt ends. Every time is a database clock time, so this machine's
// clock does not enter the numbers.
//
// By default each job is cancelled as soon as its execution has started, so
// the bench spends no model tokens. See docs/system/job-start-latency.md.
//
// Usage: node scripts/bench/job-start-latency.mjs --help
// Tests: node --test scripts/bench/__tests__/job-start-latency.test.mjs

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const USAGE = `Usage: node scripts/bench/job-start-latency.mjs [options]

  --project <id>        Project to create jobs in (default: the eve profile's)
  --profile <name>      eve CLI profile (default: the CLI's own choice)
  --api-url <url>       Eve API URL (default: the profile's)
  --class <c>           chat | job | heavy (default: job)
  --resource-class <n>  Resource class of a heavy job (default: job.c1)
  --toolchain <name>    Also give a heavy job a toolchain, e.g. python
  --mode <m>            sequential | burst (default: sequential)
  --count <n>           Jobs in all (default: 10; in burst mode, --burst-size)
  --burst-size <k>      Jobs created at once in burst mode (default: 4)
  --interval <s>        Seconds between jobs, or between bursts (default: 30)
  --harness <name>      claude, mclaude, zai, gemini, code, codex or pi
                        (default: the project's own harness)
  --model <name>        Default: the cheapest known for --harness, else its default
  --keep                Let jobs run to the end (spends tokens). Default: cancel
                        each job as soon as its execution has started
  --timeout <s>         How long a job may take to start (default: 360)
  --poll <s>            Status poll interval (default: 1)
  --out <file>          Also write the JSON summary to this file
  --dry-run             Print the commands and requests it would make; create nothing
  --help

Needs the eve CLI on PATH and signed in (eve auth login); EVE_BIN names another binary.
Progress goes to stderr, the JSON summary to stdout.`;

const PROMPT = 'Start-latency bench job. Reply with the single word OK and stop. Do not read or change any files.';
const CHEAP_MODELS = { claude: 'haiku', mclaude: 'haiku', gemini: 'gemini-2.5-flash' };
const PERCENTILE_METHOD =
  'nearest-rank: pN is the value at rank ceil(N/100 * n) in the ascending samples (p50 of an even n is the lower middle value)';
const TERMINAL_PHASES = new Set(['done', 'cancelled']);
const VALUE_FLAGS = new Set(['project', 'profile', 'api-url', 'class', 'resource-class', 'toolchain', 'mode', 'count',
  'burst-size', 'interval', 'harness', 'model', 'timeout', 'poll', 'out']);
const BOOLEAN_FLAGS = new Set(['keep', 'dry-run', 'help']);
const EVE_BIN = process.env.EVE_BIN || 'eve';

// ── Statistics ──────────────────────────────────────────────────────────────

/** Nearest-rank percentile of an ascending array; null when it is empty. */
export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1];
}

/** { n, min, p50, p95, max, mean } of the finite values (mean rounded to a whole ms). */
export function stats(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return { n: 0, min: null, p50: null, p95: null, max: null, mean: null };
  const mean = Math.round(v.reduce((sum, x) => sum + x, 0) / v.length);
  return { n: v.length, min: v[0], p50: percentile(v, 50), p95: percentile(v, 95), max: v.at(-1), mean };
}

// ── Options ─────────────────────────────────────────────────────────────────

function number(raw, name, { integer = false, min = 0 } = {}) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || (integer && !Number.isInteger(n))) {
    throw new Error(`--${name} must be ${integer ? 'an integer' : 'a number'} of at least ${min} (got "${raw}")`);
  }
  return n;
}

export function parseArgs(argv) {
  const raw = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument "${arg}"`);
    const eq = arg.indexOf('=');
    const key = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
    if (BOOLEAN_FLAGS.has(key)) {
      raw[key] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(key)) throw new Error(`Unknown option --${key}`);
    const value = eq < 0 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || value === '') throw new Error(`--${key} needs a value`);
    raw[key] = value;
  }

  const mode = raw.mode ?? 'sequential';
  const burstSize = number(raw['burst-size'] ?? 4, 'burst-size', { integer: true, min: 1 });
  const harness = raw.harness ?? null;
  const opts = {
    project: raw.project ?? null, profile: raw.profile ?? null, apiUrl: raw['api-url'] ?? null,
    cls: raw.class ?? 'job', resourceClass: raw['resource-class'] ?? 'job.c1', toolchain: raw.toolchain ?? null,
    mode, burstSize,
    count: number(raw.count ?? (mode === 'burst' ? burstSize : 10), 'count', { integer: true, min: 1 }),
    intervalS: number(raw.interval ?? 30, 'interval'),
    harness,
    model: raw.model ?? (harness ? CHEAP_MODELS[harness.split(':')[0]] ?? null : null),
    keep: Boolean(raw.keep),
    timeoutS: number(raw.timeout ?? 360, 'timeout', { min: 1 }),
    pollS: number(raw.poll ?? 1, 'poll', { min: 0.2 }),
    out: raw.out ?? null, dryRun: Boolean(raw['dry-run']), help: Boolean(raw.help),
  };
  if (!['chat', 'job', 'heavy'].includes(opts.cls)) throw new Error('--class must be chat, job or heavy');
  if (!['sequential', 'burst'].includes(mode)) throw new Error('--mode must be sequential or burst');
  if (opts.cls !== 'heavy' && (raw['resource-class'] || raw.toolchain)) {
    throw new Error('--resource-class and --toolchain make a job heavy: use them with --class heavy');
  }
  return opts;
}

// ── The eve commands ────────────────────────────────────────────────────────

/** `eve job create` for job n: tagged with the `bench` label and the run id in its title. */
export function createArgs(opts, runId, n) {
  const args = [
    'job', 'create',
    `--title=bench start-latency ${runId} ${opts.cls} ${n}/${opts.count}`,
    `--description=${PROMPT}`,
    `--labels=${opts.cls === 'chat' ? 'chat,bench' : 'bench'}`,
  ];
  if (opts.project) args.push(`--project=${opts.project}`);
  if (opts.harness) args.push(`--harness=${opts.harness}`);
  if (opts.model) args.push(`--model=${opts.model}`);
  if (opts.cls === 'heavy') args.push(`--resource-class=${opts.resourceClass}`);
  if (opts.toolchain) args.push(`--hint=toolchains=${JSON.stringify([opts.toolchain])}`);
  return [...args, '--json'];
}

const preflightArgs = (opts) => ['job', 'list', ...(opts.project ? [`--project=${opts.project}`] : []), '--label=bench', '--limit=1', '--json'];
const showArgs = (jobId) => ['job', 'show', jobId, '--verbose', '--json'];
const cancelArgs = (jobId, reason) => ['job', 'cancel', jobId, `--reason=${reason}`, '--json'];

/** The profile and API URL travel as env, not flags: `eve job create --profile` sets the harness profile. */
function eveEnv(opts) {
  const env = {};
  if (opts.profile) env.EVE_PROFILE = opts.profile;
  if (opts.apiUrl) env.EVE_API_URL = opts.apiUrl;
  return env;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    const line = text.trim().split('\n').reverse().find((l) => l.startsWith('{'));
    return JSON.parse(line ?? '');
  }
}

/** Run `eve <args>` and parse its JSON stdout. Never logs the CLI's credentials or output. */
function eve(opts, args) {
  return new Promise((resolve, reject) => {
    // Detached: a Ctrl-C in the terminal reaches only the bench, so a create in
    // flight still returns its job id and the bench can cancel that job.
    const child = spawn(EVE_BIN, args, {
      env: { ...process.env, ...eveEnv(opts) },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => reject(new Error(`cannot run ${EVE_BIN}: ${e.message}`)));
    child.on('close', (code) => {
      const what = `eve ${args.slice(0, 2).join(' ')}`;
      if (code !== 0) return reject(new Error(err.trim().split('\n')[0] || `${what} exited ${code}`));
      try {
        resolve(parseJson(out));
      } catch {
        reject(new Error(`${what} printed no JSON`));
      }
    });
  });
}

// ── Measuring ───────────────────────────────────────────────────────────────

const msBetween = (from, to) => (from && to ? Date.parse(to) - Date.parse(from) : null);
const later = (a, b) => (!b || Date.parse(a) >= Date.parse(b) ? a : b);
const startedAttempt = (view) => (view?.attempts ?? []).find((a) => a.execution_started_at) ?? null;
const latestAttempt = (view) => (view?.attempts ?? []).at(-1) ?? null;

/** One sample from a job (eve job show) and the attempt whose execution started. */
export function measure(job, attempt) {
  const meta = attempt.runtime_meta ?? {};
  const podTiming = meta.pod_timing ?? null;
  const readyAt = job.ready_at ?? null;
  return {
    job_id: job.id,
    attempt: attempt.attempt_number,
    created_at: job.created_at,
    ready_at: readyAt,
    claimed_at: attempt.started_at,
    execution_started_at: attempt.execution_started_at,
    start_ms: msBetween(readyAt ?? job.created_at, attempt.execution_started_at),
    queue_wait_ms: msBetween(later(readyAt ?? job.created_at, job.defer_until), attempt.started_at),
    orchestrator_ms: msBetween(attempt.started_at, attempt.execution_started_at),
    backend: meta.backend ?? podTiming?.backend ?? null,
    fallback: meta.fallback ?? podTiming?.fallback ?? null,
    warm: podTiming?.warm ?? null,
    pod_timing: podTiming,
  };
}

/** Where a job stood when it was last seen, for a failure's reason. */
export function describe(view) {
  if (!view) return 'no status read';
  const attempt = latestAttempt(view);
  if (!attempt) return `phase=${view.phase}, no attempt yet`;
  const parts = [`phase=${view.phase}`, `attempt#${attempt.attempt_number} ${attempt.status}`];
  const meta = attempt.runtime_meta ?? {};
  if (meta.backend) parts.push(`backend=${meta.backend}`);
  if (meta.pod_wait?.stage) parts.push(`pod ${meta.pod_wait.stage}${meta.pod_wait.reason ? `: ${meta.pod_wait.reason}` : ''}`);
  if (attempt.error_message) parts.push(`error: ${attempt.error_message}`);
  return parts.join(', ');
}

// ── Running ─────────────────────────────────────────────────────────────────

const state = { aborted: false, outstanding: new Set(), wakers: new Set() };

/** A sleep that a Ctrl-C ends early. */
function sleep(ms) {
  return new Promise((resolve) => {
    if (state.aborted || ms <= 0) return resolve();
    const wake = () => {
      clearTimeout(timer);
      state.wakers.delete(wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    state.wakers.add(wake);
  });
}

function onSigint() {
  if (state.aborted) {
    console.error(`Exiting now. Cancel these by hand: ${[...state.outstanding].join(' ') || '(none)'}`);
    process.exit(130);
  }
  state.aborted = true;
  console.error('Interrupted: cancelling the bench jobs still out (Ctrl-C again to exit at once).');
  for (const wake of [...state.wakers]) wake();
}

const seconds = (ms) => (ms == null ? '?' : `${(ms / 1000).toFixed(2)}s`);

function sampleLine(s) {
  const ms = s.pod_timing?.ms ?? {};
  const kind = s.warm ? ' warm' : ms.schedule != null ? ` (schedule ${seconds(ms.schedule)}, pull ${seconds(ms.pull)})` : '';
  const fallback = s.fallback ? `, fell back (${s.fallback})` : '';
  return `${s.job_id}  start ${seconds(s.start_ms)} = queue ${seconds(s.queue_wait_ms)}`
    + ` + orchestrator ${seconds(s.orchestrator_ms)}  backend=${s.backend ?? '?'}${kind}${fallback}`;
}

async function runOne(opts, runId, n, report) {
  if (state.aborted) return;
  const tag = `[${String(n).padStart(String(opts.count).length)}/${opts.count}]`;
  let job;
  try {
    job = await eve(opts, createArgs(opts, runId, n));
  } catch (e) {
    report.failures.push({ n, job_id: null, reason: `create failed: ${e.message}` });
    console.error(`${tag} create FAILED: ${e.message}`);
    return;
  }
  state.outstanding.add(job.id);
  report.project ??= job.project_id;

  const deadline = Date.now() + opts.timeoutS * 1000;
  let view = null;
  let readErrors = 0;
  let failure = null;
  for (;;) {
    if (state.aborted) { failure = 'interrupted'; break; }
    try {
      view = await eve(opts, showArgs(job.id));
      readErrors = 0;
    } catch (e) {
      if (++readErrors >= 5) { failure = `status reads failing: ${e.message}`; break; }
    }
    if (startedAttempt(view)) break;
    if (view && TERMINAL_PHASES.has(view.phase)) { failure = `job ${view.phase} before execution started`; break; }
    if (Date.now() > deadline) { failure = `execution did not start within ${opts.timeoutS}s`; break; }
    await sleep(opts.pollS * 1000);
  }

  const terminal = view && TERMINAL_PHASES.has(view.phase);
  if (!terminal && (failure || !opts.keep)) {
    const reason = failure ? `bench ${runId}: ${failure}` : `bench ${runId}: execution started`;
    await eve(opts, cancelArgs(job.id, reason)).catch((e) => console.error(`${tag} cancel ${job.id} failed: ${e.message}`));
  }

  if (failure) {
    report.failures.push({ n, job_id: job.id, reason: `${failure} (last seen: ${describe(view)})` });
    console.error(`${tag} ${job.id}  FAILED ${failure} (last seen: ${describe(view)})`);
  } else {
    // A runner pod's worker writes runtime_meta.pod_timing just after the start; look again briefly.
    for (const wait of [0, 2000]) {
      const meta = startedAttempt(view).runtime_meta ?? {};
      if (meta.pod_timing || !meta.backend) break;
      await sleep(wait);
      view = await eve(opts, showArgs(job.id)).catch(() => view);
    }
    const sample = { n, ...measure(view, startedAttempt(view)) };
    report.samples.push(sample);
    console.error(`${tag} ${sampleLine(sample)}`);
  }
  state.outstanding.delete(job.id);
}

function shellQuote(s) {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

function printDryRun(opts, runId) {
  const env = Object.entries(eveEnv(opts)).map(([k, v]) => `${k}=${shellQuote(v)} `).join('');
  const cmd = (args) => `${env}${[EVE_BIN, ...args].map(shellQuote).join(' ')}`;
  const project = opts.project ?? '<the profile project>';
  const each = opts.mode === 'burst' ? `in bursts of ${opts.burstSize}, ${opts.intervalS}s between bursts` : `${opts.intervalS}s apart`;
  console.log([
    `Dry run ${runId}: nothing is created.`,
    `${opts.count} job(s) of class ${opts.cls}, ${opts.mode}, ${each}; harness ${opts.harness ?? '(project default)'}, model ${opts.model ?? '(harness default)'}.`,
    '',
    'Before the first job:',
    `  ${cmd(preflightArgs(opts))}`,
    `      # GET /projects/${project}/jobs?label=bench&limit=1 (sign-in and project check)`,
    `  ${cmd(['version', '--json'])}`,
    '      # the resolved API URL; GET /health/version',
    '',
    `For each job (titles 1/${opts.count} to ${opts.count}/${opts.count}):`,
    `  ${cmd(createArgs(opts, runId, 1))}`,
    `      # POST /projects/${project}/jobs`,
    `  ${cmd(showArgs('<job-id>'))}`,
    `      # GET /jobs/<job-id>, GET /jobs/<job-id>/attempts (and /result once an attempt exists);`,
    `      # every ${opts.pollS}s until an attempt has execution_started_at, at most ${opts.timeoutS}s`,
    opts.keep
      ? '  (--keep: the job runs on; it is cancelled only if it does not start in time, or on Ctrl-C)'
      : `  ${cmd(cancelArgs('<job-id>', `bench ${runId}: execution started`))}\n      # PATCH /jobs/<job-id> {"phase":"cancelled"}`,
    `  ${cmd(showArgs('<job-id>'))}`,
    '      # once or twice more, for runtime_meta.pod_timing',
  ].join('\n'));
}

function printTable(report) {
  const rows = [['start', report.stats.start_ms], ['queue', report.stats.queue_wait_ms], ['orchestrator', report.stats.orchestrator_ms]];
  const cell = (ms) => (ms == null ? '-' : (ms / 1000).toFixed(2)).padStart(8);
  console.error(`\n${'seconds'.padEnd(13)}${'n'.padStart(4)}${['min', 'p50', 'p95', 'max', 'mean'].map((h) => h.padStart(8)).join('')}`);
  for (const [name, s] of rows) {
    console.error(`${name.padEnd(13)}${String(s.n).padStart(4)}${[s.min, s.p50, s.p95, s.max, s.mean].map(cell).join('')}`);
  }
  for (const note of report.notes) console.error(`note: ${note}`);
  if (report.failures.length) console.error(`${report.failures.length} job(s) failed; see "failures" in the summary.`);
}

export async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(`${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (opts.help) { console.log(USAGE); return 0; }
  const runId = `sl-${new Date().toISOString().replace(/[-:]|\.\d+Z$/g, '')}-${Math.random().toString(16).slice(2, 6)}`;
  if (opts.dryRun) { printDryRun(opts, runId); return 0; }

  // A cheap read that needs sign-in (refreshing a lapsed token) and the project.
  try {
    await eve(opts, preflightArgs(opts));
  } catch (e) {
    console.error(`The eve CLI is not ready: ${e.message}\nSign in with eve auth login, and pass --project or set one in the profile.`);
    return 2;
  }
  const version = await eve(opts, ['version', '--json']).catch(() => null);
  let apiHost = null;
  try { apiHost = new URL(version?.apiUrl).host; } catch { /* unknown */ }

  const report = {
    bench: 'job-start-latency', run_id: runId, api_host: apiHost, platform_version: version?.platform?.version ?? null,
    project: opts.project, class: opts.cls, resource_class: opts.cls === 'heavy' ? opts.resourceClass : null,
    toolchain: opts.toolchain, harness: opts.harness, model: opts.model,
    mode: opts.mode, count: opts.count, burst_size: opts.mode === 'burst' ? opts.burstSize : null,
    interval_s: opts.intervalS, keep: opts.keep, timeout_s: opts.timeoutS,
    started_at: new Date().toISOString(), finished_at: null, interrupted: false,
    samples: [], stats: null, percentile_method: PERCENTILE_METHOD, notes: [], failures: [],
  };
  process.on('SIGINT', onSigint);
  console.error(`Run ${runId}: ${opts.count} job(s) of class ${opts.cls}, ${opts.mode}, against ${apiHost ?? 'the profile API'}.`);

  const batch = opts.mode === 'burst' ? opts.burstSize : 1;
  for (let first = 1; first <= opts.count && !state.aborted; first += batch) {
    if (first > 1) await sleep(opts.intervalS * 1000);
    const ns = Array.from({ length: Math.min(batch, opts.count - first + 1) }, (_, i) => first + i);
    await Promise.all(ns.map((n) => runOne(opts, runId, n, report)));
  }

  report.finished_at = new Date().toISOString();
  report.interrupted = state.aborted;
  report.samples.sort((a, b) => a.n - b.n);
  report.failures.sort((a, b) => a.n - b.n);
  const pick = (key) => report.samples.map((s) => s[key]);
  report.stats = { start_ms: stats(pick('start_ms')), queue_wait_ms: stats(pick('queue_wait_ms')), orchestrator_ms: stats(pick('orchestrator_ms')) };
  const n = report.stats.start_ms.n;
  if (n > 0 && n < 20) {
    report.notes.push(`n=${n} is under 20, so p95 is not meaningful (it is the max or next to it); read max: ${report.stats.start_ms.max} ms.`);
  }

  const json = JSON.stringify(report, null, 2);
  console.log(json);
  if (opts.out) writeFileSync(opts.out, `${json}\n`);
  printTable(report);
  return state.aborted ? 130 : report.failures.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => { console.error(e.stack ?? e.message); process.exitCode = 1; },
  );
}
