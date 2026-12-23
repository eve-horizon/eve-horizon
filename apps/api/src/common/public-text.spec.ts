import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { AuthVerifyRequestSchema, MagicLinkRequestSchema } from '@eve/shared';
import { GoogleDriveOAuthController } from '../cloud-fs/google-drive-oauth.controller.js';
import { SlackOAuthController } from '../integrations/slack-oauth.controller.js';
import { SesFeedbackController } from '../webhooks/ses-feedback.controller.js';
import { SesFeedbackService } from '../webhooks/ses-feedback.service.js';

/** Anyone can call these routes with any text, and none of it may reach the API's log. */
const WORDS = 'the-private-words';

const https = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('node:https', () => https);

let logged: string[];
beforeEach(() => {
  logged = [];
  const keep = (...args: unknown[]) => { logged.push(JSON.stringify(args)); };
  vi.spyOn(console, 'log').mockImplementation(keep);
  vi.spyOn(console, 'error').mockImplementation(keep);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(keep);
});
afterEach(() => vi.restoreAllMocks());

describe('public routes keep free text out of the log', () => {
  it.each([
    ['Slack', (error: string) => new SlackOAuthController({} as never).callback(undefined, undefined, error, {} as never)],
    ['Google', (error: string) => new GoogleDriveOAuthController({} as never).callback(undefined, undefined, error)],
  ])("%s's OAuth callback logs a known error by name and any other as `other`", async (_provider, callback) => {
    await expect(callback(WORDS)).rejects.toThrow();
    await expect(callback('access_denied')).rejects.toThrow();
    expect(logged).toHaveLength(2);
    expect(logged[0]).toContain('other');
    expect(logged[1]).toContain('access_denied');
    expect(logged.join()).not.toContain(WORDS);
  });

  it('a mail feedback message that is refused is logged by the reason, in fixed words', async () => {
    const service = new SesFeedbackService((() => []) as never);
    const controller = new SesFeedbackController(service);
    const signed = { TopicArn: WORDS, MessageId: WORDS, Signature: 'eA==', SignatureVersion: '2', SigningCertURL: 'https://sns.eu-west-1.amazonaws.com/x.pem' };
    for (const message of [
      { ...signed, SignatureVersion: WORDS },
      { ...signed, SigningCertURL: `https://${WORDS}.example/x.pem` },
      { ...signed, SigningCertURL: WORDS },
      { ...signed, Signature: undefined },
    ]) {
      await expect(controller.handle({}, message)).rejects.toThrow();
    }
    vi.stubEnv('EVE_SES_FEEDBACK_TOPIC_ARN', 'arn:aws:sns:eu-west-1:111122223333:feedback');
    await expect(new SesFeedbackController(new SesFeedbackService((() => []) as never)).handle({}, signed)).rejects.toThrow('TopicArn is not the one');
    vi.unstubAllEnvs();
    expect(logged).toHaveLength(5);
    expect(logged.join()).not.toContain(WORDS);
  });

  it('a certificate that cannot be fetched is named by its error code, not by the host the message chose', async () => {
    https.request.mockImplementation(() => ({
      on: (event: string, listener: (error: Error) => void) => {
        if (event === 'error') listener(Object.assign(new Error(`getaddrinfo ENOTFOUND sns.${WORDS}.amazonaws.com`), { code: 'ENOTFOUND' }));
      },
      end: () => undefined,
    }));
    const message = { Type: 'Notification', TopicArn: 'arn', Signature: 'eA==', SignatureVersion: '2', SigningCertURL: `https://sns.${WORDS}.amazonaws.com/x.pem` };
    await expect(new SesFeedbackService((() => []) as never).handle(message)).rejects.toThrow(/^SNS fetch failed: ENOTFOUND$/);
  });
});

describe('sign-in requests', () => {
  it('names a challenge by its id only, so a database error never quotes other text', () => {
    const verify = (challenge_id: string) => AuthVerifyRequestSchema.safeParse({ challenge_id, signature: 's' }).success;
    expect(verify('7f0c2b1e-9d1c-4a53-8a4f-0c1f0e2d3b4a')).toBe(true);
    expect(verify(WORDS)).toBe(false);
  });

  it('bounds the address a sign-in link goes to and returns to', () => {
    const link = (body: object) => MagicLinkRequestSchema.safeParse({ email: 'alice@acme.example', project_id: 'proj_shop', ...body }).success;
    expect(link({ redirect_to: 'https://app.acme.example/orders?id=7&tab=items#top' })).toBe(true);
    expect(link({ redirect_to: `https://app.acme.example/?q=${'a'.repeat(2048)}` })).toBe(false);
    expect(link({ redirect_to: 'https://app.acme.example/\nmore' })).toBe(false);
    expect(link({ email: `${'a'.repeat(250)}@acme.example` })).toBe(false);
  });
});
