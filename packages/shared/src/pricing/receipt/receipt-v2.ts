import type { FxSnapshot, Money } from '../types.js';

export type ExecutionReceiptScope = {
  type: 'attempt';
  attempt_id: string;
  job_id: string;
  project_id: string;
  org_id: string;
};

export type ExecutionReceiptTiming = {
  created_at: string;
  ready_at: string | null;
  claimed_at: string;
  execution_started_at: string | null;
  ended_at: string | null;
  wall_ms: number | null;
  billable_ms: number | null;
};

export type ExecutionReceiptPhases = {
  queue_wait_ms: number | null;
  orchestrator_ms: number | null;
  runner_ms: number | null;
  workspace_ms: number | null;
  secrets_ms: number | null;
  hooks_ms: number | null;
  harness_ms: number | null;
};

/**
 * Where `orchestrator_ms` went for a job run in a runner pod, from the
 * attempt's `runtime_meta.pod_timing` (the worker's millisecond marks and the
 * pod's whole-second condition times). Null phases were not measured.
 */
export type ExecutionReceiptStartup = {
  backend: 'pod' | 'sandbox';
  runner_class: string;
  /** A claim served by a pod warmed before it. */
  warm: boolean | null;
  node: string | null;
  /** Claimed to the worker beginning dispatch: orchestrator and worker preparation. */
  prepare_ms: number | null;
  /** Claimed to the worker receiving the job: the orchestrator's part of prepare_ms. */
  handoff_ms: number | null;
  egress_ms: number | null;
  /** A SandboxClaim given up for a plain pod: the time it cost. */
  fallback_ms: number | null;
  create_ms: number | null;
  /** Create sent to the pod (or claim) seen Ready: the whole wait for a pod. */
  ready_ms: number | null;
  schedule_ms: number | null;
  volume_ms: number | null;
  init_ms: number | null;
  pull_ms: number | null;
  start_ms: number | null;
  boot_ms: number | null;
  health_ms: number | null;
  submit_ms: number | null;
};

export type ExecutionReceiptLlmTotals = {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
};

export type ExecutionReceiptLlmModelBreakdown = {
  provider: string;
  model: string;
  source: 'byok' | 'managed';
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
};

export type ExecutionReceiptCompute = {
  runtime: 'local' | 'k8s';
  resource_class: string | null;
  requested: { vcpu: number | null; memory_gib: number | null };
  usage: { vcpu_seconds: number; memory_gib_seconds: number };
};

export type ExecutionReceiptPricing = {
  rate_card: { name: string; version: number; effective_at: string };
  markup_pct: number;
  billing_currency: string;
  fx: FxSnapshot | null;
};

export type ExecutionReceiptBaseCostUsd = {
  llm_usd: Money;
  llm_byok_usd: Money;
  llm_managed_usd: Money;
  compute_usd: Money;
  total_usd: Money;
  llm_rates: Array<{
    provider: string;
    model: string;
    source: 'byok' | 'managed';
    input_per_million_usd: string;
    output_per_million_usd: string;
    cache_read_per_million_usd: string | null;
    cache_write_per_million_usd: string | null;
    reasoning_per_million_usd: string | null;
  }>;
  compute_rates: {
    resource_class: string | null;
    vcpu_hour_usd: string | null;
    memory_gib_hour_usd: string | null;
  } | null;
};

export type ExecutionReceiptBilledCost = {
  total: Money;
  llm: Money;
  compute: Money;
};

/**
 * Which credential the harness selected, read from the attempt's
 * `claude_auth_selected` / `codex_auth_selected` log. Key name and scope only —
 * never a secret value.
 */
export type ExecutionReceiptAuth = {
  harness: string | null;
  source: string | null;
  secret_key: string | null;
  scope_type: string | null;
  scope_id: string | null;
};

export type ExecutionReceiptV2 = {
  version: 2;
  scope: ExecutionReceiptScope;
  timing: ExecutionReceiptTiming;
  phases: ExecutionReceiptPhases;
  /** Runner pod start-up, when the attempt ran in one and recorded it. */
  startup?: ExecutionReceiptStartup | null;
  llm: {
    total_calls: number;
    totals: ExecutionReceiptLlmTotals;
    by_model: ExecutionReceiptLlmModelBreakdown[];
  };
  compute: ExecutionReceiptCompute;
  auth: ExecutionReceiptAuth | null;
  pricing: ExecutionReceiptPricing;
  base_cost_usd: ExecutionReceiptBaseCostUsd;
  billed_cost: ExecutionReceiptBilledCost;
};

