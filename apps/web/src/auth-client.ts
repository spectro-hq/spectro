import { z } from 'zod';

export const hostedConsole = import.meta.env.PROD;

export function hasHostedLoginFailure(search: string): boolean {
  return new URLSearchParams(search).get('auth_error') === 'login_failed';
}

export function apiReadHeaders(token: string): HeadersInit {
  return hostedConsole ? {} : { authorization: `Bearer ${token}` };
}

export async function fetchConsoleSession(): Promise<{
  readonly userId: string;
  readonly csrfToken: string;
}> {
  const response = await fetch('/v1/auth/session', { credentials: 'same-origin' });
  if (!response.ok) throw new Error(response.status === 401 ? 'signed_out' : 'session_unavailable');
  return z.object({ userId: z.string(), csrfToken: z.string() }).parse(await response.json());
}

export async function readApiErrorMessage(response: Response, fallback: string): Promise<string> {
  const body: unknown = await response.json().catch(() => undefined);
  const parsed = z.object({ error: z.object({ message: z.string() }) }).safeParse(body);
  return parsed.success ? parsed.data.error.message : fallback;
}

export async function csrfJsonHeaders(): Promise<Headers> {
  const session = await fetchConsoleSession();
  return new Headers({ 'content-type': 'application/json', 'x-csrf-token': session.csrfToken });
}

export async function fetchApiJson<T>(input: {
  readonly url: string;
  readonly schema: z.ZodType<T>;
  readonly token?: string;
  readonly signal?: AbortSignal | undefined;
  readonly fallbackError: string;
  readonly createError?: (message: string, status: number) => Error;
}): Promise<T> {
  const response = await fetch(input.url, {
    credentials: 'same-origin',
    headers: apiReadHeaders(input.token ?? ''),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  if (!response.ok) {
    const message = await readApiErrorMessage(
      response,
      `${input.fallbackError} with status ${response.status}.`,
    );
    throw input.createError ? input.createError(message, response.status) : new Error(message);
  }
  return input.schema.parse(await response.json());
}

export async function logoutConsole(): Promise<void> {
  const session = await fetchConsoleSession();
  const response = await fetch('/v1/auth/logout', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'x-csrf-token': session.csrfToken },
  });
  if (!response.ok) throw new Error('Sign out failed. Please try again.');
  window.location.assign('/app/');
}
