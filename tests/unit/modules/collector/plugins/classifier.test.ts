import {
  classifyResponse,
  retryAfterMs,
} from '../../../../../src/modules/collector/plugins/classifier';

describe('classifyResponse', () => {
  it.each([
    [{ httpStatus: 200, body: '<table>', tableFound: true }, 'ok'],
    [{ httpStatus: 200, body: '<img id="captchaImage"><table>', tableFound: true }, 'ok'],
    [{ httpStatus: undefined, body: '', tableFound: false }, 'error'],
    [{ httpStatus: 503, body: 'Service Unavailable', tableFound: false }, 'error'],
    [{ httpStatus: 429, body: '', tableFound: false }, 'rate_limited'],
    [{ httpStatus: 200, body: 'Too many requests, slow down', tableFound: false }, 'rate_limited'],
    [{ httpStatus: 403, body: '', tableFound: false }, 'blocked'],
    [{ httpStatus: 200, body: '<h1>Access Denied</h1>', tableFound: false }, 'blocked'],
    [{ httpStatus: 200, body: '<input name="CaptchaText">', tableFound: false }, 'captcha'],
    [
      { httpStatus: 200, body: 'Checking your browser before accessing', tableFound: false },
      'js_required',
    ],
    [
      { httpStatus: 200, body: '<p>Please enable JavaScript</p>', tableFound: false },
      'js_required',
    ],
    [{ httpStatus: 200, body: '<p>Welcome</p>', tableFound: false }, 'layout_changed'],
    [{ httpStatus: 404, body: 'Not found', tableFound: false }, 'layout_changed'],
  ])('%j -> %s', (input, status) => {
    expect(classifyResponse(input)).toBe(status);
  });
});

describe('retryAfterMs', () => {
  const now = new Date('2026-12-22T10:00:00Z');
  it('reads seconds and HTTP dates', () => {
    expect(retryAfterMs('120', now)).toBe(120_000);
    expect(retryAfterMs('Tue, 22 Dec 2026 10:00:30 GMT', now)).toBe(30_000);
  });
  it('is undefined when missing or unreadable', () => {
    expect(retryAfterMs(null, now)).toBeUndefined();
    expect(retryAfterMs('soon', now)).toBeUndefined();
  });
});
