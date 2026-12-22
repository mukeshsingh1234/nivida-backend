/**
 * Error codes, HTTP statuses and user messages from the error code table in api-contracts.md.
 * Do not add a code here without adding it to api-contracts.md first.
 */
export const ERROR_CODES = {
  VALIDATION_ERROR: { status: 422, message: 'Some fields are not valid.' },
  UNAUTHENTICATED: { status: 401, message: 'Please sign in to continue.' },
  FORBIDDEN: { status: 403, message: "You don't have access to this page." },
  NOT_FOUND: { status: 404, message: "We couldn't find what you were looking for." },
  TENDER_NOT_FOUND: { status: 404, message: "This tender doesn't exist or was removed." },
  OTP_INVALID: { status: 400, message: 'The code is wrong or has expired. Request a new one.' },
  OTP_LOCKED: { status: 429, message: 'Too many wrong codes. Try again in 15 minutes.' },
  RATE_LIMITED: {
    status: 429,
    message: 'Too many requests. Please wait a minute and try again.',
  },
  CHANNEL_EXISTS: { status: 409, message: 'This channel is already added.' },
  CHANNEL_CODE_INVALID: {
    status: 400,
    message: "That code didn't match. Check the latest message we sent.",
  },
  FEEDBACK_LINK_INVALID: {
    status: 410,
    message: 'This link has expired. Open the tender in Nivida to give feedback.',
  },
  SIGNATURE_INVALID: { status: 401, message: 'Invalid signature.' },
  SOURCE_NAME_TAKEN: { status: 409, message: 'A source with this name already exists.' },
  JOB_NOT_DEAD: { status: 409, message: 'Only failed jobs can be replayed.' },
  PHONE_TAKEN: {
    status: 409,
    message: 'This mobile number is already used by another account.',
  },
  UNSUBSCRIBE_LINK_INVALID: {
    status: 400,
    message: 'This unsubscribe link is not valid. You can turn off alerts in Settings.',
  },
  INTERNAL_ERROR: {
    status: 500,
    message: 'Something went wrong on our side. Please try again in a few minutes.',
  },
} as const satisfies Record<string, { status: number; message: string }>;

export type ErrorCode = keyof typeof ERROR_CODES;

/** One problem with one input field, as sent in error.details. */
export type FieldError = { field: string; message: string };

export type AppErrorOptions = {
  /** Replaces the default message, for endpoints in api-contracts.md that use a more specific one. */
  message?: string;
  details?: FieldError[];
  /** Seconds the client should wait; sent as the Retry-After header. */
  retryAfterSeconds?: number;
  /** The underlying error, for the logs only. Never sent to the client. */
  cause?: unknown;
};

/**
 * An expected error. Services return it inside a Result (err(new AppError(...)));
 * only the error middleware turns it into an HTTP response.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: FieldError[];
  readonly retryAfterSeconds?: number;

  constructor(code: ErrorCode, options: AppErrorOptions = {}) {
    super(options.message ?? ERROR_CODES[code].message, { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.status = ERROR_CODES[code].status;
    if (options.details) this.details = options.details;
    if (options.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export class ValidationError extends AppError {
  constructor(details: FieldError[], message?: string) {
    super('VALIDATION_ERROR', { details, ...(message ? { message } : {}) });
  }
}

export class NotFoundError extends AppError {
  constructor(code: 'NOT_FOUND' | 'TENDER_NOT_FOUND' = 'NOT_FOUND') {
    super(code);
  }
}

export class UnauthenticatedError extends AppError {
  constructor() {
    super('UNAUTHENTICATED');
  }
}

export class ForbiddenError extends AppError {
  constructor() {
    super('FORBIDDEN');
  }
}

export class ConflictError extends AppError {
  constructor(code: 'CHANNEL_EXISTS' | 'SOURCE_NAME_TAKEN' | 'JOB_NOT_DEAD' | 'PHONE_TAKEN') {
    super(code);
  }
}

export class RateLimitedError extends AppError {
  constructor(retryAfterSeconds?: number, message?: string) {
    super('RATE_LIMITED', {
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      ...(message ? { message } : {}),
    });
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}
