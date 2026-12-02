import { BadRequestException, Body, ConflictException, Controller, Get, Headers, HttpCode, Inject, Post, UnauthorizedException, type OnModuleDestroy } from '@nestjs/common';
import {
  RUNNER_INBOUND_KEY_HEADER,
  RUNNER_SPARE_IDLE_ENV,
  RUNNER_SPARE_PROJECT_ENV,
  RunnerApiClient,
  runnerSubmitError,
  runnerSubmitKeyMatches,
  withCorrelationContext,
  type RunnerResultReport,
  type RunnerSubmit,
} from '@eve/shared';
import { RUNNER_EXECUTOR, type RunnerExecutor } from './runner.executor.js';
import { RUNNER_SELF_CHECK, type RunnerSelfCheck } from './runner-self-check.js';

/**
 * A runner pod's only routes. /health answers from the process alone. The
 * submit takes one job, authenticated by a key whose hash the pod carries:
 * its own inbound key (a plain pod) or the worker's pool key (a warm-pool
 * pod); a pod with neither takes none. It runs the job in the background. The
 * result goes to the API with the job's own token, and the pod then exits.
 */
@Controller()
export class RunnerController implements OnModuleDestroy {
  private taken = false;
  /** A spare's project (runner-pods.md, spares): it takes a job of that project only. */
  private readonly spareProject = process.env[RUNNER_SPARE_PROJECT_ENV] || null;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(RUNNER_EXECUTOR) private readonly executor: RunnerExecutor,
    @Inject(RUNNER_SELF_CHECK) private readonly selfCheck: RunnerSelfCheck,
  ) {
    // A spare not taken within its idle life ends (Succeeded); the reaper removes it.
    const idleSeconds = Number(process.env[RUNNER_SPARE_IDLE_ENV] ?? '');
    if (this.spareProject && Number.isFinite(idleSeconds) && idleSeconds > 0) {
      this.idleTimer = setTimeout(() => {
        if (this.taken) return;
        console.log(`[runner] spare for ${this.spareProject} not taken in ${idleSeconds} s; exiting`);
        process.exit(0);
      }, idleSeconds * 1000);
      this.idleTimer.unref();
    }
  }

  onModuleDestroy(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
  }

  @Get('health')
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Post('runner/submit')
  @HttpCode(202)
  submit(
    @Headers(RUNNER_INBOUND_KEY_HEADER) key: string | undefined,
    @Body() body: RunnerSubmit,
  ): { accepted: true; attempt_id: string } {
    if (!runnerSubmitKeyMatches(key)) {
      throw new UnauthorizedException('Runner inbound key required');
    }
    const error = runnerSubmitError(body);
    if (error) throw new BadRequestException(error);
    if (this.taken) throw new ConflictException('This runner has already taken its job');
    if (this.spareProject && body.project_id !== this.spareProject) {
      throw new ConflictException('This runner is a spare for another project');
    }
    this.taken = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    void withCorrelationContext({ jobId: body.job_id, attemptId: body.attempt_id }, () => this.runInBackground(body))
      .catch((err) => console.error('[runner] Background execution failed:', err));
    return { accepted: true, attempt_id: body.attempt_id };
  }

  private async runInBackground(submit: RunnerSubmit): Promise<void> {
    // The job (and its Eve CLI) talks to the API the worker named, with the job's token.
    process.env.EVE_API_URL = submit.api_url;
    const client = new RunnerApiClient({ apiUrl: submit.api_url, jobToken: submit.job_token, jobId: submit.job_id, attemptId: submit.attempt_id });
    // The self-check runs while the runner prepares the job (checkout,
    // resources, attachments); the executor waits for it before skills and
    // anything the project controls (hooks, the harness), so job code still
    // finds the slot taken.
    const check = this.selfCheck(submit, client).catch((err): RunnerResultReport => ({
      success: false,
      exit_code: 1,
      error_code: 'self_check_not_recorded',
      error: `The runner could not record its self-check (${err instanceof Error ? err.message : String(err)}), so the job did not run.`,
    }));
    const executed = this.executor.run(submit, client, { beforeJobCode: () => check })
      .catch((err): RunnerResultReport => ({ success: false, exit_code: 1, error: err instanceof Error ? err.message : String(err) }));
    // A refusal is the result as soon as it is known: preparation (a slow
    // checkout, say) does not hold it up, and stops at the gate.
    let report = await Promise.race([executed, check.then((refusal) => refusal ?? executed)]);
    // Fail closed: a check that refused the job, or was never recorded, is the result.
    report = (await check) ?? report;
    try {
      await client.pushResult(report);
    } catch (err) {
      console.error(`[runner] Failed to report the result: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      // One job per pod: the pod ends (Succeeded) once its result is reported.
      if (process.env.EVE_RUNNER_SELF_TERMINATE === '1') setTimeout(() => process.exit(0), 1000);
    }
  }
}
