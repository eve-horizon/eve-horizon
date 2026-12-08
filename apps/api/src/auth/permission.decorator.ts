import { SetMetadata } from '@nestjs/common';
import type { Permission } from './permissions.js';

export const PERMISSION_KEY = 'required_permission';

/**
 * Declare what permission(s) an endpoint requires.
 * Multiple permissions use OR semantics — any one suffices.
 */
export const RequirePermission = (...permissions: Permission[]) =>
  SetMetadata(PERMISSION_KEY, permissions);

export const SCOPE_NARROWED_KEY = 'scope_narrowed';

/**
 * Mark a handler that narrows its own results to a restricted caller's scope
 * (a job, service or service-principal token, or an org-bound user token).
 * Org-bound user tokens may call such a handler without a project, org or
 * project-owned resource in the path; every other handler needs one.
 */
export const ScopeNarrowed = () => SetMetadata(SCOPE_NARROWED_KEY, true);

export const CHECKS_OWN_CALLER_KEY = 'checks_own_caller';

/**
 * Mark a handler that declares no permission because it checks its caller
 * itself: the caller's own identity, keys or secrets, a system-admin check,
 * or a role check the guard cannot express. Every route needs one of
 * `@Public`, `@RequirePermission` or this, or the route-coverage test fails
 * (route-coverage.spec.ts), so a route is never open by omission. On such a
 * route the guard refuses job, service, service-principal and org-bound
 * tokens; other user tokens, app-link tokens included, reach the handler,
 * which must check them.
 */
export const ChecksOwnCaller = () => SetMetadata(CHECKS_OWN_CALLER_KEY, true);

export const LINKED_JOB_READ_KEY = 'linked_job_read';

/**
 * Mark a read of one job's own record, result or attachments. A job token
 * may make it, with GET or HEAD, on a job linked to its family by a
 * dependency; every other route that names a job needs the job to be in the
 * token's own family (rule jobs.family_scope).
 */
export const LinkedJobRead = () => SetMetadata(LINKED_JOB_READ_KEY, true);
