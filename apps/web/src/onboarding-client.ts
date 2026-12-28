import { z } from 'zod';
import { csrfJsonHeaders, readApiErrorMessage } from './auth-client.js';

export const onboardingConfigSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('off') }),
  z.strictObject({ mode: z.literal('oidc') }),
  z.strictObject({
    mode: z.literal('waitlist'),
    waitlistUrl: z.string().refine((value) => {
      try {
        const url = new URL(value);
        return (
          /^https:\/\/[^/?#@]+(?:[/?#]|$)/iu.test(value) &&
          !/[\s\\]/u.test(value) &&
          !url.username &&
          !url.password
        );
      } catch {
        return false;
      }
    }),
  }),
]);
const projectIdSchema = z.string().regex(/^prj_[A-Za-z0-9_-]{1,120}$/u);
const organizationId = z.string().regex(/^org_[A-Za-z0-9_-]{1,120}$/u);
const environmentSchema = z.string().min(1).max(64);
const metadata = z.strictObject({
  id: z.string().regex(/^key_[A-Za-z0-9_-]{1,120}$/u),
  environment: environmentSchema,
  label: z.string(),
  keyHint: z.string(),
  allowedOrigins: z.array(z.string()).max(20),
  createdAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
});
const resources = {
  attemptId: z.string().regex(/^onb_[A-Za-z0-9_-]{1,120}$/u),
  organization: z.strictObject({
    id: organizationId,
    name: z.string(),
    role: z.enum(['owner', 'admin']),
  }),
  project: z.strictObject({
    id: projectIdSchema,
    organizationId,
    name: z.string(),
    environments: z.array(environmentSchema).length(1),
  }),
};
const created = z.strictObject({
  ...resources,
  replayed: z.literal(false),
  ingestionEndpoint: z.url({ protocol: /^https?$/u }),
  writeKey: z.strictObject({ key: z.string().regex(/^spk_[A-Za-z0-9_-]{43}$/u), metadata }),
});
const replay = z.strictObject({ ...resources, replayed: z.literal(true), writeKey: metadata });
const statusSchema = z.discriminatedUnion('firstEventReceived', [
  z.strictObject({ firstEventReceived: z.literal(false) }),
  z.strictObject({
    firstEventReceived: z.literal(true),
    latestEventId: z.string(),
    latestEventName: z.string(),
    latestTimestampMs: z.number().int().nonnegative(),
  }),
]);

export type OnboardingResult = z.infer<typeof created> | z.infer<typeof replay>;
export interface OnboardingInput {
  readonly organizationName: string;
  readonly projectName: string;
  readonly environment: string;
  readonly allowedOrigins?: readonly string[];
}

let fallbackKey: string | undefined;
export function onboardingIdempotencyKey(): string {
  const name = 'spectro.onboarding.idempotency.v1';
  try {
    const existing = sessionStorage.getItem(name);
    if (existing && /^[A-Za-z0-9._:-]{16,128}$/u.test(existing)) return existing;
    fallbackKey ??= crypto.randomUUID();
    sessionStorage.setItem(name, fallbackKey);
    return fallbackKey;
  } catch {
    fallbackKey ??= crypto.randomUUID();
    return fallbackKey;
  }
}

export async function fetchOnboardingConfig(): Promise<z.infer<typeof onboardingConfigSchema>> {
  const response = await fetch('/v1/public/onboarding-config', {
    credentials: 'omit',
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('Setup is temporarily unavailable.');
  return onboardingConfigSchema.parse(await response.json());
}

export async function bootstrapOnboarding(input: OnboardingInput): Promise<OnboardingResult> {
  const headers = await csrfJsonHeaders();
  headers.set('Idempotency-Key', onboardingIdempotencyKey());
  const response = await fetch('/v1/onboarding/bootstrap', {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: JSON.stringify(input),
  });
  if (!response.ok)
    throw new Error(
      await readApiErrorMessage(response, 'Could not create your workspace. Try again.'),
    );
  const result =
    response.status === 201
      ? created.safeParse(await response.json())
      : replay.safeParse(await response.json());
  if (!result.success || (response.status !== 200 && response.status !== 201))
    throw new Error('Could not confirm setup. Retry with the same details.');
  return result.data;
}

export async function fetchOnboardingStatus(
  projectId: string,
  environment: string,
  signal: AbortSignal,
): Promise<z.infer<typeof statusSchema>> {
  const query = new URLSearchParams({ projectId, environment });
  const response = await fetch(`/v1/onboarding/status?${query}`, {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  });
  if (!response.ok) throw new Error('Event status is temporarily unavailable.');
  return statusSchema.parse(await response.json());
}
