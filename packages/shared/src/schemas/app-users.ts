import { z } from 'zod';

/**
 * App users: people who sign in to one environment of a project's app by an
 * email link, with no org membership. See docs/plans/app-users-plan.md.
 */

export const AppUserSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  env_name: z.string(),
  email: z.string(),
  created_at: z.string(),
  last_sign_in_at: z.string().nullable(),
}).strict();

export type AppUserResponse = z.infer<typeof AppUserSchema>;

export const AppUserListResponseSchema = z.object({
  data: z.array(AppUserSchema),
  pagination: z.object({
    limit: z.number().int(),
    offset: z.number().int(),
    total: z.number().int(),
  }),
});

export type AppUserListResponse = z.infer<typeof AppUserListResponseSchema>;

export const AppUserListQuerySchema = z.object({
  email: z.string().email().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
}).strict();

export const AppUserLinkRequestSchema = z.object({
  email: z.string().trim().email().max(320),
  /** One of the environment's own origins (https://host). The callback path comes from the manifest. */
  origin: z.string().url().max(2048),
  /** False: only an existing app user gets a link; an unknown address is 404. */
  create: z.boolean().default(true),
  /** Opaque to Eve, handed back once at the exchange. Never put in a URL. */
  state: z.string().max(8192).optional(),
}).strict();

export type AppUserLinkRequest = z.infer<typeof AppUserLinkRequestSchema>;

export const AppUserLinkResponseSchema = z.object({
  link: z.string(),
  expires_at: z.string(),
  /** True when the address is already an app user in this environment. */
  known: z.boolean(),
  app_user_id: z.string().nullable(),
}).strict();

export type AppUserLinkResponse = z.infer<typeof AppUserLinkResponseSchema>;

export const AppSessionExchangeRequestSchema = z.object({
  code: z.string().min(16).max(256),
}).strict();

export const AppSessionRequestSchema = z.object({
  session: z.string().min(16).max(256),
}).strict();

export const AppSessionUserSchema = z.object({
  kind: z.literal('app_user'),
  id: z.string(),
  email: z.string(),
}).strict();

export const AppSessionExchangeResponseSchema = z.object({
  session: z.string(),
  expires_at: z.string(),
  app_user: AppSessionUserSchema,
  state: z.string().nullable(),
}).strict();

export type AppSessionExchangeResponse = z.infer<typeof AppSessionExchangeResponseSchema>;

export const AppSessionResolveResponseSchema = z.object({
  expires_at: z.string(),
  app_user: AppSessionUserSchema,
}).strict();

export type AppSessionResolveResponse = z.infer<typeof AppSessionResolveResponseSchema>;

export const AppSessionEndResponseSchema = z.object({
  ended: z.boolean(),
}).strict();
