import {
  AppError,
  ConflictError,
  ERROR_CODES,
  NotFoundError,
  RateLimitedError,
  ValidationError,
} from '../../../../src/shared/utils/errors';

describe('ERROR_CODES', () => {
  it('has exactly the codes of api-contracts.md with their HTTP status', () => {
    const statuses = Object.fromEntries(
      Object.entries(ERROR_CODES).map(([code, { status }]) => [code, status]),
    );
    expect(statuses).toEqual({
      VALIDATION_ERROR: 422,
      UNAUTHENTICATED: 401,
      FORBIDDEN: 403,
      NOT_FOUND: 404,
      TENDER_NOT_FOUND: 404,
      OTP_INVALID: 400,
      OTP_LOCKED: 429,
      RATE_LIMITED: 429,
      CHANNEL_EXISTS: 409,
      CHANNEL_CODE_INVALID: 400,
      FEEDBACK_LINK_INVALID: 410,
      SIGNATURE_INVALID: 401,
      SOURCE_NAME_TAKEN: 409,
      JOB_NOT_DEAD: 409,
      PHONE_TAKEN: 409,
      UNSUBSCRIBE_LINK_INVALID: 400,
      INTERNAL_ERROR: 500,
    });
  });
});

describe('AppError', () => {
  it('takes status and message from the code', () => {
    const error = new AppError('TENDER_NOT_FOUND');
    expect(error).toMatchObject({
      code: 'TENDER_NOT_FOUND',
      status: 404,
      message: "This tender doesn't exist or was removed.",
    });
    expect(error.details).toBeUndefined();
  });

  it('accepts a more specific message from api-contracts.md', () => {
    const error = new RateLimitedError(3600, 'Too many codes requested. Try again after an hour.');
    expect(error).toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      retryAfterSeconds: 3600,
      message: 'Too many codes requested. Try again after an hour.',
    });
  });

  it('builds the typed helpers with the right codes', () => {
    expect(new NotFoundError().code).toBe('NOT_FOUND');
    expect(new ConflictError('CHANNEL_EXISTS').status).toBe(409);
    expect(
      new ValidationError([{ field: 'email', message: 'Enter a valid email address.' }]),
    ).toMatchObject({ code: 'VALIDATION_ERROR', status: 422, details: [{ field: 'email' }] });
  });
});
