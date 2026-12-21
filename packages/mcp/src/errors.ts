import { sanitizeWithToken } from './bounds.js';
import { CONTRACT_VERSION, type ValidationIssue } from './schemas.js';

export const TOOL_ERROR_CODES = [
  'invalid_arguments',
  'invalid_window',
  'invalid_query',
  'invalid_cursor',
  'configuration_invalid',
  'missing_token',
  'invalid_token',
  'forbidden',
  'rate_limited',
  'api_unavailable',
  'api_unreachable',
  'api_timeout',
  'redirect_rejected',
  'api_response_invalid',
  'api_response_too_large',
  'output_budget_exceeded',
  'internal_error',
] as const;

export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

export interface ToolErrorOptions {
  readonly retryable?: boolean;
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;
  readonly issues?: readonly ValidationIssue[];
}

export class ToolError extends Error {
  readonly code: ToolErrorCode;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;
  readonly issues?: readonly ValidationIssue[];

  constructor(code: ToolErrorCode, message: string, options: ToolErrorOptions = {}) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    if (options.httpStatus !== undefined) this.httpStatus = options.httpStatus;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
    if (options.issues !== undefined && options.issues.length > 0) {
      this.issues = options.issues.slice(0, 10);
    }
  }
}

export interface ErrorDocument {
  readonly contractVersion: typeof CONTRACT_VERSION;
  readonly ok: false;
  readonly error: {
    readonly code: ToolErrorCode;
    readonly message: string;
    readonly retryable: boolean;
    readonly httpStatus?: number;
    readonly retryAfterSeconds?: number;
    readonly issues?: readonly ValidationIssue[];
  };
}

function boundIssue(issue: ValidationIssue, token?: string): ValidationIssue {
  const active = token ?? '';
  const path = sanitizeWithToken(issue.path, active)
    .replaceAll(/[^A-Za-z0-9_.[\]/:-]/gu, '_')
    .slice(0, 128);
  const message = sanitizeWithToken(issue.message, active).slice(0, 160);
  return {
    path: path.length > 0 ? path : '/',
    message: message.length > 0 ? message : 'is invalid',
  };
}

export function toToolError(error: unknown): ToolError {
  if (error instanceof ToolError) return error;
  return new ToolError('internal_error', 'An internal error occurred.', { retryable: false });
}

export function toErrorDocument(error: unknown, token?: string): ErrorDocument {
  const toolError = toToolError(error);
  const issues = toolError.issues?.slice(0, 10).map((issue) => boundIssue(issue, token));
  return {
    contractVersion: CONTRACT_VERSION,
    ok: false,
    error: {
      code: toolError.code,
      message:
        sanitizeWithToken(toolError.message, token ?? '').slice(0, 256) || 'An error occurred.',
      retryable: toolError.retryable,
      ...(toolError.httpStatus === undefined ? {} : { httpStatus: toolError.httpStatus }),
      ...(toolError.retryAfterSeconds === undefined
        ? {}
        : { retryAfterSeconds: toolError.retryAfterSeconds }),
      ...(issues === undefined || issues.length === 0 ? {} : { issues }),
    },
  };
}

export function exitCodeForErrorCode(code: ToolErrorCode): number {
  switch (code) {
    case 'invalid_arguments':
    case 'invalid_window':
    case 'invalid_query':
    case 'invalid_cursor':
    case 'configuration_invalid':
      return 2;
    case 'missing_token':
    case 'invalid_token':
      return 3;
    case 'forbidden':
      return 4;
    case 'rate_limited':
      return 5;
    case 'api_unavailable':
    case 'api_unreachable':
    case 'api_timeout':
    case 'redirect_rejected':
    case 'api_response_invalid':
    case 'api_response_too_large':
      return 6;
    case 'output_budget_exceeded':
    case 'internal_error':
      return 1;
  }
}
