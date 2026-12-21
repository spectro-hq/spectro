import { containsCredentialMaterial } from './bounds.js';
import { ToolError } from './errors.js';

export function assertArgumentsContainNoCredentials(value: unknown, activeToken: string): void {
  if (argumentsContainCredentials(value, activeToken, 0)) {
    throw new ToolError(
      'invalid_arguments',
      'Tool arguments must not contain credential material.',
      { issues: [{ path: 'arguments', message: 'must not contain credential material' }] },
    );
  }
}

function argumentsContainCredentials(value: unknown, activeToken: string, depth: number): boolean {
  if (depth > 32) return false;
  if (typeof value === 'string') return containsCredentialMaterial(value, activeToken);
  if (Array.isArray(value)) {
    return value.some((entry) => argumentsContainCredentials(entry, activeToken, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (containsCredentialMaterial(key, activeToken)) return true;
      if (argumentsContainCredentials(entry, activeToken, depth + 1)) return true;
    }
  }
  return false;
}

function invalidApiResponse(): ToolError {
  return new ToolError('api_response_invalid', 'The Product API returned an invalid response.');
}

export function assertSafeIdentity(value: string | undefined, activeToken: string): void {
  if (value !== undefined && containsCredentialMaterial(value, activeToken)) {
    throw invalidApiResponse();
  }
}

export function guardOpaqueCursor<T extends string | undefined>(value: T, activeToken: string): T {
  if (typeof value === 'string' && containsCredentialMaterial(value, activeToken)) {
    throw invalidApiResponse();
  }
  return value;
}

export function exactLinkFilterValue(
  value: string | undefined,
  activeToken: string,
): string | undefined {
  if (value === undefined || value.length === 0) return undefined;
  if (containsCredentialMaterial(value, activeToken)) return undefined;
  return value;
}

export function assertOutputContainsNoCredentials(
  document: Record<string, unknown>,
  activeToken: string,
): void {
  if (containsCredentialMaterial(JSON.stringify(document), activeToken)) {
    throw invalidApiResponse();
  }
}
