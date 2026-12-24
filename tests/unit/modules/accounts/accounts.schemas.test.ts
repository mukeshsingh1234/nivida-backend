import {
  channelIdParamsSchema,
  otpRequestSchema,
  otpVerifySchema,
  updateChannelSchema,
  updateMeSchema,
} from '../../../../src/modules/accounts/accounts.schemas';

const messages = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
  result.error?.issues.map((issue) => issue.message);

describe('otpRequestSchema', () => {
  it('trims and lower-cases the email', () => {
    expect(otpRequestSchema.parse({ email: '  Owner@SharmaBuilders.IN ' })).toEqual({
      email: 'owner@sharmabuilders.in',
    });
  });

  it.each([
    [{}],
    [{ email: 'not-an-email' }],
    [{ email: 42 }],
    [{ email: `${'a'.repeat(250)}@x.in` }],
  ])('rejects %j with the A.3 message', (body) => {
    expect(messages(otpRequestSchema.safeParse(body))).toEqual(['Enter a valid email address.']);
  });
});

describe('otpVerifySchema', () => {
  it.each(['12345', '1234567', 'abcdef', '12 456'])('rejects code %s', (code) => {
    const result = otpVerifySchema.safeParse({ email: 'a@b.co', code });
    expect(messages(result)).toEqual(['The code must be 6 digits.']);
  });

  it('accepts 6 digits, leading zeros included', () => {
    expect(otpVerifySchema.parse({ email: 'a@b.co', code: '012345' }).code).toBe('012345');
  });
});

describe('updateMeSchema', () => {
  it.each(['9876543210', '+919876543210', '919876543210', '98765 43210', '+91-98765-43210'])(
    'stores %s as +919876543210',
    (phone) => {
      expect(updateMeSchema.parse({ phone }).phone).toBe('+919876543210');
    },
  );

  it.each(['12345', '5876543210', '+449876543210', '98765432101'])('rejects phone %s', (phone) => {
    expect(messages(updateMeSchema.safeParse({ phone }))).toEqual([
      'Enter a 10-digit mobile number.',
    ]);
  });

  it('allows null to clear and an empty body to change nothing', () => {
    expect(updateMeSchema.parse({ name: null, phone: null })).toEqual({ name: null, phone: null });
    expect(updateMeSchema.parse({})).toEqual({});
  });

  it('trims the name and limits it to 100 characters', () => {
    expect(updateMeSchema.parse({ name: '  Rakesh Sharma ' }).name).toBe('Rakesh Sharma');
    expect(updateMeSchema.safeParse({ name: 'x'.repeat(101) }).success).toBe(false);
    expect(updateMeSchema.safeParse({ name: '   ' }).success).toBe(false);
  });
});

describe('channelIdParamsSchema', () => {
  it('turns the path id into a number', () => {
    expect(channelIdParamsSchema.parse({ id: '32' })).toEqual({ id: 32 });
  });

  it.each(['0', '-1', '1.5', 'abc'])('rejects id %s', (id) => {
    expect(channelIdParamsSchema.safeParse({ id }).success).toBe(false);
  });
});

describe('updateChannelSchema', () => {
  it.each([true, false])('accepts enabled = %s', (enabled) => {
    expect(updateChannelSchema.parse({ enabled })).toEqual({ enabled });
  });

  it('needs at least one field', () => {
    expect(messages(updateChannelSchema.safeParse({}))).toEqual(['Send enabled, timing or both.']);
  });

  it.each([[{ enabled: 'false' }], [{ enabled: 0 }], [{ enabled: null }]])('rejects %j', (body) => {
    expect(messages(updateChannelSchema.safeParse(body))).toEqual([
      'enabled must be true or false.',
    ]);
  });
});
