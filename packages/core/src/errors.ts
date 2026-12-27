export type TransportFailureClassification = 'retryable' | 'retryable_with_delay' | 'permanent';

export type TransportErrorScope = 'key' | 'project';
export type TransportErrorWindow = 'burst' | 'monthly';
export type TransportErrorResource = 'events' | 'bytes';

export interface SpectroTransportErrorOptions extends ErrorOptions {
  readonly status?: number;
  readonly code?: string;
  readonly retryAfterMs?: number;
  readonly classification?: TransportFailureClassification;
  readonly scope?: TransportErrorScope;
  readonly window?: TransportErrorWindow;
  readonly resource?: TransportErrorResource;
}

export class SpectroValidationError extends Error {
  override readonly name = 'SpectroValidationError';
}

export class SpectroTransportError extends Error {
  override readonly name = 'SpectroTransportError';
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly retryAfterMs: number | undefined;
  readonly classification: TransportFailureClassification;
  readonly scope: TransportErrorScope | undefined;
  readonly window: TransportErrorWindow | undefined;
  readonly resource: TransportErrorResource | undefined;

  constructor(message?: string, options?: SpectroTransportErrorOptions) {
    super(
      message,
      options !== undefined && 'cause' in options ? { cause: options.cause } : undefined,
    );
    this.status = options?.status;
    this.code = options?.code;
    this.retryAfterMs = options?.retryAfterMs;
    this.classification = options?.classification ?? 'retryable';
    this.scope = options?.scope;
    this.window = options?.window;
    this.resource = options?.resource;
  }
}
