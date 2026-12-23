import { z, type ZodTypeAny } from 'zod';

/** Why an empty permission list is refused on a step, workflow, pipeline or run. */
export const EMPTY_PERMISSIONS_REFUSAL =
  'an empty list does not mean none: name what the job may do (jobs:read is the least), or leave permissions out for the default';

/** The permissions a manifest or a run gives a job's token. Left out, the job gets its kind's default. */
export const jobPermissions = () => z.array(z.string().min(1)).min(1, EMPTY_PERMISSIONS_REFUSAL);

export const PaginationSchema = z.object({
  limit: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  count: z.number().int().nonnegative(),
});

export type Pagination = z.infer<typeof PaginationSchema>;

export const ApiListPaginationSchema = z.object({
  total: z.number().int().nonnegative(),
  limit: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  has_more: z.boolean().optional(),
  next_offset: z.number().int().nonnegative().nullable().optional(),
});

export type ApiListPagination = z.infer<typeof ApiListPaginationSchema>;

export const createApiListResponseSchema = <T extends ZodTypeAny>(itemSchema: T) => z.object({
  data: z.array(itemSchema),
  pagination: ApiListPaginationSchema.optional(),
});

export const createApiSingleResponseSchema = <T extends ZodTypeAny>(itemSchema: T) => z.object({
  data: itemSchema,
});

export type ApiListResponse<T> = {
  data: T[];
  pagination?: ApiListPagination;
};

export type ApiSingleResponse<T> = {
  data: T;
};

/**
 * Git SHA validation schema - requires exactly 40 lowercase hex characters.
 * Rejects branch names and short SHAs to ensure data integrity.
 */
export const GitShaSchema = z
  .string()
  .length(40, 'git_sha must be exactly 40 characters')
  .regex(/^[a-f0-9]{40}$/, {
    message:
      'git_sha must be a 40-character lowercase hex SHA. Did you pass a branch name or uppercase SHA? Use the CLI to resolve refs automatically.',
  });

/** Org/project membership role — the platform-wide member-role value set. */
export const MemberRoleSchema = z.enum(['owner', 'admin', 'member']);
export type MemberRole = z.infer<typeof MemberRoleSchema>;

/** File/mount access mode. */
export const AccessModeSchema = z.enum(['read_only', 'write_only', 'read_write']);
export type AccessMode = z.infer<typeof AccessModeSchema>;

/** Job execution persistence mode. */
export const ExecutionModeSchema = z.enum(['persistent', 'ephemeral']);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

/** Org-or-project scoping selector. */
export const OrgProjectScopeSchema = z.enum(['org', 'project']);
export type OrgProjectScope = z.infer<typeof OrgProjectScopeSchema>;

/** Org document lifecycle status. */
export const DocLifecycleStatusSchema = z.enum(['active', 'stale', 'archived', 'expired']);
export type DocLifecycleStatus = z.infer<typeof DocLifecycleStatusSchema>;
