# Workflows

> Status: Current
> Last Updated: 2026-05-19
> Purpose: Describe manifest-defined workflows, multi-step job DAG expansion, and the event-driven model.

## Overview

Workflows are defined in `.eve/manifest.yaml` and compile to a **job DAG** at
invocation time. A single workflow invocation produces one root container job
plus one child job per step. Dependencies between steps are expressed via
`depends_on` and wired through the job relation system (`blocks` type), so the
scheduler automatically respects ordering.

## Definition (Manifest)

```yaml
workflows:
  ingestion-pipeline:
    with_apis:
      - coordinator
    steps:
      - name: prepare
        script:
          run: "eve job list --json"
          timeout_seconds: 60
      - name: ingest
        depends_on: [prepare]
        agent:
          name: ingestion
      - name: extract
        depends_on: [ingest]
        agent:
          name: extraction
      - name: review
        depends_on: [extract]
        agent:
          name: reviewer
```

### Workflow Files

Large workflows can live in repo-local files and be referenced from the
manifest. The recommended layout is one directory per workflow:

```text
.eve/workflows/
  acme-make-plan/
    workflow.yaml
    prompts/
      plan.md
      review.md
```

Reference the workflow directory from `.eve/manifest.yaml`:

```yaml
workflows:
  acme-make-plan:
    $ref: .eve/workflows/acme-make-plan
```

When `$ref` points to a directory, `eve project sync` and
`eve manifest validate` load `<directory>/workflow.yaml` (or
`workflow.yml`). `$ref` may also point directly to a `.yaml` or `.yml` file.
References are resolved by the CLI before manifest sync; the API stores only
the expanded workflow definition and rejects unresolved `$ref` values.

Workflow files can keep long prompts in Markdown files with `agent.prompt_file`:

```yaml
# .eve/workflows/acme-make-plan/workflow.yaml
description: Plan -> review -> publish.
steps:
  - name: plan
    agent:
      name: acme-planner
      prompt_file: prompts/plan.md
```

Prompt files are read verbatim and expanded into `agent.prompt` during sync.
`prompt_file` paths are resolved relative to the workflow file directory and
must stay inside the repository.

### Step Fields

| Field | Required | Description |
|-------|----------|-------------|
| `name` | Yes | Unique name within the workflow |
| `agent` / `script` / `run` | Yes | Exactly one execution kind. `agent` creates an agent job. `script` or shorthand `run` creates a worker-executed script job with `script_command` and optional `script_timeout_seconds`; the worker executes it asynchronously and streams output to attempt logs |
| `depends_on` | No | List of step names that must complete before this step runs |
| `git` | No | Job git controls for this step (`ref`, `ref_policy`, `branch`, `create_branch`, `commit`, `push`, `remote`) |
| `resource_refs` | No | Step resource policy: `inherit`, `none`, or selected resource names/labels. Overrides workflow-level policy |
| `env_overrides` | No | Secret-backed or literal environment overrides for this step job. Merged over workflow-level defaults |
| `toolchains` | No | Valid toolchain names (`python`, `media`, `rust`, `java`, `kotlin`). Valid on `agent`, `script`, and shorthand `run` steps |
| `secrets` | No | Secrets allowlist for an `agent` step: the job receives only these secrets (from any scope), narrowed further by the agent's `access.secrets`. Not valid on `script`/`run` steps, which receive only their `env_overrides`. Distinct from `requires.secrets`, which checks that secrets exist. See [secrets.md](./secrets.md#agent-secrets-allowlist) |

### Workflow-Level Fields

| Field | Description |
|-------|-------------|
| `with_apis` | App APIs available to all steps (see [agent-app-api-access.md](./agent-app-api-access.md)) |
| `git` | Default job git controls inherited by steps unless overridden |
| `resource_refs` | Default invocation resource policy for steps (`inherit` by default, `none`, or selected refs) |
| `env_overrides` | Default environment overrides applied to every step job |
| `toolchains` | Default toolchains for steps that do not declare their own. Agent steps use this only when neither the step nor the agent config declares toolchains |
| `db_access` | Database access level (`read_only` / `read_write`) |
| `hints` | Merged into the root job and its step jobs at invocation time (gates, timeouts, harness prefs). `log: lifecycle` keeps private content out of the jobs' logs and results: see [Private content](#private-content) |
| `trigger` | Event trigger for automatic invocation |

## Multi-Step Job DAG Expansion

When a workflow is invoked, the API compiles it into a job tree:

1. A **root container job** is created with workflow metadata in `hints`
2. One **child job per step** is created as a child of the root
3. `depends_on` references are wired as `blocks`-type job relations
4. The scheduler moves child jobs to `ready` only when all blockers are `done`

When a step runs, the results of its completed dependencies are appended to its
prompt under "Prior Step Results", and a step `condition` reads the status of
the step it names (matched on the step name the workflow gave it). A step takes
input only from steps the workflow compiled for the same run: children of the
same root that carry a step name set by the workflow (jobs created through the
jobs API never carry one, even under a run root), and that run as the step's
own actor or as the user who invoked the run (the root's actor; steps no user
started count as one actor, whether recorded with no actor or as `system`).

A condition is evaluated only when the step it names is `done` and that step's
latest attempt completed (`succeeded`). When it is read and not met, the step is
skipped (`close_reason: condition_not_met`) and the steps after it go on. A step
whose condition names a step that was skipped by its own condition is skipped
too, so a skip carries down a chain of conditional steps. The step is also
skipped when the named step was cancelled, runs as someone it may not read, or
cannot be found in the run, or when the condition cannot be read. While the
named step has not finished, the step waits. When the named step was closed as
`done` without completing an attempt, and not by its own condition, the step
fails with a reason saying so, and the steps after it are cancelled as after any
failure.

The root and compiled steps of a run keep the actor they were created with:
only that actor can change what they run or their attachments, and anyone else
is refused with 403 (see "Job Actor on Update" in `job-api.md`). To run a step
again as yourself, use workflow retry; a retrier's replacement steps run as the
retrier and still read the run's original steps, which run as the invoker.

A compiled step's dependencies come from the workflow definition: adding or
removing one through `POST /jobs/{job_id}/dependencies` or
`DELETE /jobs/{job_id}/dependencies/{related_job_id}` is refused with 409.

Under the project's `strict` security profile (rule `jobs.run_step_change`, see
`security-profiles.md`), a run's root and steps change only through the run:
moving them to another phase (including done or cancelled), changing
`review_required`, claim, release, submit, approve, reject, and changes to what
they run are accepted only from the run's actor with their own user token, a job
token of one of the run's compiled steps, or a project admin (`jobs:admin`).
Anyone else gets 403; under `audit` the change is allowed and recorded. Under
`strict`, cancelling a step also cancels the steps after it, as a failure does.

### Job Tree

```
[*] proj-abc12345 [Workflow] ingestion-pipeline
 |- [-] proj-abc12345.1 [ingestion-pipeline] ingest
 |- [-] proj-abc12345.2 [ingestion-pipeline] extract
 |- [-] proj-abc12345.3 [ingestion-pipeline] review
```

### Response

The invocation response includes `step_jobs` mapping step names to child job IDs:

```json
{
  "job_id": "proj-abc12345",
  "status": "active",
  "step_jobs": [
    { "job_id": "proj-abc12345.1", "step_name": "ingest" },
    { "job_id": "proj-abc12345.2", "step_name": "extract", "depends_on": ["ingest"] },
    { "job_id": "proj-abc12345.3", "step_name": "review", "depends_on": ["extract"] }
  ]
}
```

### Per-Step Resolution

Each step resolves its own execution context independently:

- **Agent**: resolved from the project's agent registry by name
- **Script**: `script.run`, `script.command`, or top-level `run` becomes a
  child job with `execution_type: script`. Script steps skip harness and
  assignee resolution, preserve `permissions`/`scope`, and are dispatched to
  the worker script executor. The worker accepts the dispatch quickly, runs the
  bash command in the background, streams stdout/stderr into execution logs, and
  emits runner events when the command finishes. `script.timeout` /
  `script.timeout_seconds` is the command timeout, so long-running scripts can
  cross ingress/request timeout boundaries without failing the parent workflow
  step.
- **Harness**: step-level `harness` overrides the agent's default
- **Harness profile**: step-level `harness_profile` overrides the agent's default
- **Toolchains**: valid values are `python`, `media`, `rust`, `java`, and
  `kotlin`. Script and shorthand `run` steps resolve `step.toolchains >
  workflow.toolchains > []`. Agent steps resolve `step.toolchains > agent
  config toolchains > workflow.toolchains > []`. Resolved toolchains are
  persisted on the child job as `hints.toolchains`. Empty arrays behave like
  omission. Workflow `action` steps remain unsupported and cannot declare
  toolchains. Worker script/run jobs and inline agent-runtime jobs provision
  declared toolchains before launching the shell or harness. If provisioning
  fails, the attempt fails with `result_json.error_code =
  "toolchain_unavailable"`.
- **Resource refs**: invocation refs are inherited by every step by default,
  including dependent steps. Workflow-level `resource_refs` sets a default
  policy for all steps; step-level `resource_refs` overrides it. Use `none` to
  opt out, or a selector array to pass only refs whose `name`, `label`,
  `mount_path`, `uri`, or `metadata.name` matches.
- **Env overrides**: workflow-level, step-level, and invocation-level
  `env_overrides` are merged by key for each executable step job. Invocation
  request overrides win, then step-level overrides, then workflow defaults.
  `${secret.KEY}` placeholders are resolved only inside the worker or
  agent-runtime before launching the harness or script shell. Workflow `script`
  and shorthand `run` steps receive the resolved values as bash environment
  variables, the same way agent steps receive them in the harness env.
- **Token scope**: workflow-level, step-level, and invocation-level `scope`
  blocks are intersected for each executable step job and persisted as
  `jobs.token_scope`. The orchestrator uses that same scope for the `.org`
  mount and the minted job token.
- **Git controls**: workflow-level `git` is inherited, step-level `git` overrides
  individual fields, and string fields such as `ref`, `branch`, and
  `commit_message` can reference workflow inputs with `${inputs.name}` or event
  payload fields with `${event.payload.path}`

### Resource Ref Access

```yaml
workflows:
  create-design:
    resource_refs: inherit  # optional default
    steps:
      - name: read-sources
        agent: { name: designer }
      - name: publish
        depends_on: [read-sources]
        resource_refs: none
        agent: { name: publisher }

  scoped-design:
    resource_refs: [brief, design-system]
    steps:
      - name: review
        agent: { name: reviewer }
```

The root workflow job records the full invocation resource list for audit.
Every child step receives the effective subset, and `step_jobs[].resource_refs`
reports the mode, source, selector list, and selected count.

### Env Overrides

Use workflow `env_overrides` for defaults that every step needs and step
`env_overrides` for narrower secrets:

```yaml
workflows:
  research:
    env_overrides:
      WEB_SEARCH_API_KEY: ${secret.WEB_SEARCH_API_KEY}
    steps:
      - name: search
        agent: { name: researcher }
      - name: publish
        depends_on: [search]
        env_overrides:
          PUBLISH_API_KEY: ${secret.PUBLISH_API_KEY}
        agent: { name: publisher }
```

Callers can add or override keys per invocation:

```bash
eve workflow run research --env-override WEB_SEARCH_API_KEY='${secret.WEB_SEARCH_API_KEY}'
eve workflow invoke research --env-override MODE=diagnostic
```

Request-supplied overrides require `jobs:harness_override`, and `${secret.KEY}`
placeholders also require `secrets:read`. Manifest-declared workflow overrides
are validated during manifest parse/sync and are applied to internal
event-triggered workflows as well.

### Workflow Token Scope

Use workflow or step `scope` to narrow a step job's API authority and org
filesystem mount:

```yaml
workflows:
  scoped-review:
    scope:
      orgfs:
        allow_prefixes: [/groups/projects/proj-a/**]
    steps:
      - name: review
        agent: { name: reviewer }
        scope:
          cloud_fs:
            allow_mount_ids: [mount_a]
```

Supported axes match access binding scopes: `orgfs`, `orgdocs`, `envdb`, and
`cloud_fs`. Workflow, step, and invocation scopes are intersected; empty
intersections fail closed. Request-supplied scope requires `jobs:harness_override`.
Request-supplied `permissions` and `scope` need a user who started the run: they
are refused when there is none, and otherwise judged against that user before any
job is created.
The CLI does not expose `--scope-*` flags yet.

Under the org's `strict` [security profile](./security-profiles.md), org files,
docs and cloud-fs reach a step only through its scope: a step with no scope gets
none (no org-fs mount either); a run no user started may not declare `orgfs`,
`orgdocs` or `cloud_fs` entries at all, so such a step is refused when the run is
created; each `orgfs`, `orgdocs` and `cloud_fs` entry (a `*` included) must sit
inside the starting user's role bindings, unless that user is an org owner or
admin; and neither a project role nor the org `member` role implies a scope over
org data. Pipeline steps' `scope` is judged the same way (not under `legacy`).
The orchestrator gives a job org data only from a scope the API judged for the
user who started it. Within its scope, a job token's org doc and memory searches,
org search, agent KV, distillation, org-fs listings, events, shares and public
paths, and cloud-fs listing are held to the scope; script and `run` action steps
mint their token under the same rule as agent steps.
`audit` records each case.

A step's `permissions:` are its job token's, and nothing is added to them. A step
that leaves them out takes the invocation's, else the workflow's (or pipeline's),
else the default of its kind: `DEFAULT_AGENT_PERMISSIONS`,
`DEFAULT_SCRIPT_JOB_PERMISSIONS` or, for an `action` of type `run`, the minimal
job permissions below. An agent's `access.permissions` work differently: they are
added to `DEFAULT_AGENT_PERMISSIONS`, and the step's list is then not used. An
empty list is refused in all of these: it reads as none, and would have given the
default. The least a step can list is `[jobs:read]`.

Step `permissions:` for the job token may only list permissions the invoking
actor holds. Org-management permissions (`orgs:create`, `orgs:write`,
`orgs:admin`, `orgs:invite`, `projects:create`, `integrations:write`,
`endpoints:write`, `system:read`, `system:admin`) count only when the actor holds
them through their org role; a project role alone does not let a step grant them.
Org data admin permissions (`orgfs:admin`, `orgdocs:admin`, `cloud_fs:admin`) are
judged like other project permissions (built-in project role, custom role bindings
or org role).
The same rule applies to pipeline step permissions. Manual pipeline runs
(`POST /projects/:id/pipelines/:name/run`) and pipeline deploys run as the
calling user.

When no user started the run (event triggers, schedules, internal runs), the
step keeps its declared project permissions, but platform (`system:*`),
org-management and org data admin permissions are withheld: they are dropped, logged, and listed in
the step job's `hints.token_permissions_withheld`. A step left with no declared
permission gets the minimal job permissions (`jobs:read`, `jobs:write`,
`projects:read`, `envs:read`), not its executor's broader default (agent steps:
`DEFAULT_AGENT_PERMISSIONS`; script steps: `DEFAULT_SCRIPT_JOB_PERMISSIONS`).

Job tokens are also held to this when minted and verified: they never carry
`system:*`, and carry org-management permissions only for a job a user started
and only those that user holds at org level (this also covers agent `access`
permissions).

## Validation

`eve manifest validate` checks workflow graphs at sync time:

| Check | Error |
|-------|-------|
| Duplicate step names | `Duplicate step name '{name}' in workflow '{workflow}'` |
| Missing or ambiguous execution kind | `Workflow step must define exactly one of action, script, agent, or run` |
| Cyclic dependencies | `Cycle detected in workflow '{workflow}': {step_a} -> {step_b} -> ... -> {step_a}` |
| Invalid `depends_on` references | `Step '{name}' depends on unknown step '{ref}' in workflow '{workflow}'` |
| Invalid `env_overrides` | Uses job `env_overrides` validation: uppercase keys, no reserved runtime env vars, only `${secret.KEY}` expressions, and 4 KB merged payload limit |
| Invalid `scope` | Uses access binding scope validation: arrays for path prefixes, env DB identifiers, and Cloud FS mount ids |
| Invalid `hints.log` | `hints.log takes one value, "lifecycle"; leave it out to keep full logs` |
| `log: lifecycle` anywhere but `workflows.<name>.hints` (a step, an agent, a pipeline, `x-eve.defaults`), or spelt `Log`, `logs` or `logging`; and in a workflow's `hints`, any other key that starts with `log`, or `lifecycle` | `this has no effect here; to keep content out of the logs, set log: lifecycle in workflows.<name>.hints`. An input, argument or environment variable called `log` is not this setting and is accepted |
| An empty `permissions` list | `an empty list does not mean none: name what the job may do (jobs:read is the least), or leave permissions out for the default` |

## Invocation

Invoking a workflow creates the job DAG. See
[workflow-invocation.md](./workflow-invocation.md) for API endpoints, CLI
commands, and `wait` behavior.

```bash
eve workflow run myproject ingestion-pipeline --input '{"source": "s3://bucket/data"}'
eve harness validate --project myproject --workflow ingestion-pipeline
```

If a terminal workflow failed after successful predecessor steps, retry only the
tail instead of invoking the whole workflow again:

```bash
eve workflow retry <root-job-id> --failed
eve workflow retry <root-job-id> --from review
```

Retry creates fresh replacement child jobs, marks the replaced current steps as
superseded in their hints, preserves the original materialized inputs/git
controls/resource refs, and rewires dependencies so downstream prior-step
result injection reads from the replacement attempts.

A retry runs as the user who asks for it, never as whoever ran the workflow
before: the replacement steps record the retrier as their actor, and their copied
job-token permissions and scope are judged again for the retrier (refused if the
retrier does not hold them; withheld as for any run with no user when nobody
asked).

## Non-Chat Notifications

Workflow steps that need to notify a Slack channel should use the first-class
notifications API instead of reading integrations or handling raw Slack tokens:

```bash
eve notifications send \
  --project <project_id_or_slug> \
  --channel eve-horizon-notifications \
  --message "Plan published: https://github.com/org/repo/pull/123"
```

The command requires `notifications:send`. Grant it only to the publishing agent
or service that needs outbound notifications:

```yaml
agents:
  publisher:
    access:
      permissions:
        - notifications:send
```

`--channel` also takes a Slack member ID (`U...` or `W...`), which sends that
person a direct message.

Eve resolves the org Slack integration server-side and posts to Slack without
exposing the bot token in the job environment. See
[integrations.md](./integrations.md#channel-notifications-for-non-chat-workflows).

## Workflow Hints

Workflow definitions may include a `hints` block. These hints are merged into
the root job at invocation time (API, CLI, or event triggers). Use this for
remediation gates, timeouts, or harness preferences.

```yaml
workflows:
  fix-ci-failure:
    hints:
      gates: ["remediate:proj_abc123:staging"]
```

### Private content

A job's log normally keeps everything: each tool's input and result, the model's
words, and the final message. For a workflow that handles private content, such
as people's mail, set `log: lifecycle`:

```yaml
workflows:
  sort-letters:
    hints:
      log: lifecycle
    steps:
      - name: sort
        agent:
          name: sorter
```

Every job of the workflow (its root, agent steps and script steps) then keeps
what happened and drops what was said:

| Kept | Dropped |
|------|---------|
| Start, end, exit code, durations | The prompt, the model's text and thinking |
| Harness, model, token counts, cost, receipts | Tool inputs and results |
| Tool names, and when each was used | The final message, and every `json-result` field but `eve.status` and what a `waiting` job wakes on |
| `eve.status`, so the workflow finishes as usual | A script's command, stdout and stderr in its log and result |
| A failure code with fixed words | Error text, stderr, lines the harness prints that are not events |

The content is dropped in the process that runs the harness or script (the
runner pod, or the worker or agent runtime for an inline run), before a log row,
result or error leaves it. The API applies the same filter to everything a
runner sends (its log, events, findings, `runtime_meta`, result and refreshed
credential; it takes no thread messages), and the orchestrator to the result it
receives. That covers an older runner image, and job code that calls the runner's
routes with its own token.

What is kept is a fixed list. A row type, a field or a value that is not on it is
dropped, so a harness that changes its output loses detail. Names are kept only
when Eve knows them already:

- A tool of the harness's own keeps its name. An MCP tool is `mcp`, any other
  name is `other`.
- A model keeps its name when the job names it (`harness_options.model`, or its
  profile's) or it is on Eve's built-in rate card. Any other is `other`, and its
  tokens have no price in the receipt.
- Numbers and times have a bounded length.
- Of the job's git work, whether it pushed and how many commits it made are kept,
  not their ids, refs or branch.

**Who can set it.** Only the synced manifest. Creating a job (singly or in a
batch) with `hints.log` is refused, a PATCH keeps the job's own value and refuses
another, and workflow input has no effect on it. `eve job show <job-id> --json`
shows `hints.log` on a job that has it. A retried run keeps the setting it was
started with; run the workflow again after changing the manifest.

**Failures** show as a code: `job_cancelled`, `budget_exceeded`,
`toolchain_unavailable`, `missing_secret_override`, `secrets_unavailable`,
`resource_hydration_failed`, `workspace_failed`, `hook_failed`,
`git_policy_failed`, `self_check_failed`, `rule_refused`, `runner_unavailable`,
`runner_lost`, `runner_timeout`, `script_timeout`, `script_failed`,
`spawn_failed`, `auth_failed`, `quota_exceeded`, `rate_limited`,
`provider_overloaded`, `context_too_long`, `model_unavailable`, `model_refused`,
`turn_limit`, `network_error`, `harness_failed` or `job_failed`. The provider
codes are read from the harness's error output, and the others from errors Eve
itself raised, never from the model's words.

**What follows from it:**

- A later step does not get this workflow's earlier results in its prompt, and a
  step condition can test only `status`. Pass data between steps through your
  own store.
- `eve-message` blocks and progress updates are not relayed, to the parent's
  thread or to chat.
- The job's workspace is always deleted when it ends, whatever
  `EVE_CLEANUP_WORKSPACE_ON_*` says, and session files a harness keeps in the
  checkout are removed before the commit policy runs.

**What it does not cover:**

- Workflow input and the step's own prompt, which are stored on the job
  (`description`, `hints.request_json`). Pass a reference to private content, not
  the content.
- The names, labels and metadata of resources attached to the run.
- Commits and pushes that the job's git controls ask for.
- Whatever job code sends elsewhere: see the next section.
- What the model provider keeps, and any telemetry the harness is configured to
  send.
- The runner pod's own disk and termination message, until the pod is deleted.
- A release in progress. Rely on it once the API, orchestrator, worker, runner
  image and agent runtime all run a release that has it.

#### Job code that sends content itself

The setting keeps content out of what Eve records about a job. It does not stop
a job from writing content somewhere, and a model that reads other people's text
can be talked into it. So, for a job that reads text you do not trust:

- **Leave the agent no shell and no web tool.** If it needs a command, allow whole,
  exact command lines and nothing else: a prefix or a wildcard lets it add words of
  its own. This is the rule; the next two add to it and do not replace it.
- Give each step `permissions: [jobs:read]`, and give its agent no
  `access.permissions`, which would bring the defaults back.
- Limit where its pod connects with `x-eve.egress.hosts` under the `strict` profile
  ([egress policies](egress-policies.md)). That alone is not enough. Under `strict`
  a pod still reaches Eve's public API, the model provider, the instance's public
  apps and DNS for any name, and a job with a shell can put words in any of them.

What a job that can make a request can still put text in, inside Eve:

| With | Given by default to | What it can store text in |
|------|---------------------|---------------------------|
| `jobs:write` | Agent, script and `run` steps | New jobs (which do not take the setting), a continued attempt's prompt, a job's title, description, labels, hints and harness options, submit summaries, release and review notes, attachments |
| `threads:write` | Agent steps | Thread messages and events, new org threads, app conversation events |
| `envs:write`, `envdb:write` | Script steps | Environment settings and deploy inputs, SQL and migrations |
| `jobs:read` | All of them | Nothing in Eve by itself. With `with_apis`, it gets a token for the linked app's own API |
| Any other permission | Steps and agents that declare it | What it is for: `orgdocs:write` and `orgfs:write` files, `events:write` events, `notifications:send` and `chat:write` messages, `workflows:write` workflow input, `secrets:write` secrets |
| No permission | Anyone | What the routes for signing in and asking for access take: short text that an admin, or the person signing in, gets to see. And two things the API's own log repeats: a correlation id of up to 64 characters, and the address a sign-in link goes to |

The runner's routes need no permission either, only the job's token. They store no
text, but job code that calls them chooses what the rows and the result say: which
known tools, models and failure codes, how many tokens and commits, how long.
Someone could encode a message in those numbers. A refreshed Codex credential also
carries a refresh token, and can carry an access token, that Eve cannot check: up
to 8 KB each, into the encrypted secret store.

A model with no shell and no web tool can still choose which tools it calls, in
what order, and how long it talks, all of which the log shows, and what it passes
to the tools and commands it has.

## Triggers (Manifest)

Workflows may include a `trigger` block. The orchestrator matches triggers and
creates workflow jobs when events match.

```yaml
workflows:
  nightly-audit:
    trigger:
      github:
        event: pull_request
        branch: main
```

Pull request triggers start workflow jobs only for same-repository PRs by an
owner, member or collaborator; see
[pipelines.md](./pipelines.md#pull-request-events).

## Planned (Not Implemented)

- Request/response schema validation
- Skill-based workflows (OpenSkills with workflow metadata). See `docs/system/skills-workflows.md`.
