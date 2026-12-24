import type { AlertMessage } from '../../../../src/modules/notifier/channels/alert-channel';
import {
  createEmailChannel,
  formatValue,
  renderEmail,
} from '../../../../src/modules/notifier/channels/email';
import { maskAddress } from '../../../../src/modules/notifier/notifier.service';
import {
  signUnsubscribeToken,
  verifyUnsubscribeToken,
} from '../../../../src/modules/notifier/unsubscribe-token';

const message: AlertMessage = {
  title: 'RCC road <b>& drain</b>',
  department: 'PWD Uttarakhand',
  value: 24_000_000,
  closingAt: new Date('2027-01-05T09:30:00Z'),
  reasons: ['Road work', 'Dehradun'],
  change: null,
  tenderUrl: 'https://app.test/tenders/7',
  relevantUrl: 'https://app.test/f/yes',
  notRelevantUrl: 'https://app.test/f/no',
  unsubscribeUrl: 'https://app.test/u/t',
  oneClickUrl: 'https://api.test/api/v1/u/t',
};

describe('renderEmail', () => {
  it('has the facts, the reasons and every link, with the closing time in IST', () => {
    const { subject, text } = renderEmail(message);
    expect(subject).toBe('New tender: RCC road <b>& drain</b>');
    for (const part of [
      'PWD Uttarakhand',
      'Rs 2.40 crore',
      '5 Jan 2027',
      '3:00',
      'Why it fits: Road work, Dehradun',
      message.tenderUrl,
      message.relevantUrl,
      message.notRelevantUrl,
      message.unsubscribeUrl,
    ]) {
      expect(text).toContain(part);
    }
  });

  it('says what changed in an alert about a change', () => {
    const { subject, text, html } = renderEmail({ ...message, change: 'title <i>changed</i>' });
    expect(subject).toMatch(/^Tender changed: /);
    expect(text).toContain('What changed: title <i>changed</i>');
    expect(html).not.toContain('<i>');
    expect(renderEmail(message).text).not.toContain('What changed');
  });

  it('escapes text from the portal in the HTML', () => {
    const { html } = renderEmail(message);
    expect(html).not.toContain('<b>');
    expect(html).toContain('RCC road &#60;b&#62;&#38; drain');
  });

  it('has the one-click unsubscribe headers', () => {
    expect(renderEmail(message).headers).toEqual({
      'List-Unsubscribe': '<https://api.test/api/v1/u/t>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
  });

  it('leaves out what is not known, and keeps the subject short and on one line', () => {
    const { subject, text } = renderEmail({
      ...message,
      title: `Road\r\nBcc: x@example.com ${'a'.repeat(200)}`,
      value: null,
      closingAt: null,
      reasons: [],
    });
    expect(subject).not.toMatch(/[\r\n]/);
    expect(subject.length).toBeLessThanOrEqual(112);
    expect(text).not.toMatch(/Rs |Closes|Why it fits/);
  });

  it.each([
    [24_000_000, 'Rs 2.40 crore'],
    [8_500_000, 'Rs 85.00 lakh'],
    [45_000, 'Rs 45,000'],
  ])('writes %d as %s', (value, text) => expect(formatValue(value)).toBe(text));
});

describe('createEmailChannel', () => {
  const sendWith = (error?: object) =>
    createEmailChannel({
      send: () =>
        error ? Promise.reject(Object.assign(new Error('refused'), error)) : Promise.resolve(),
    }).send('a@example.com', message);

  it.each([
    [undefined, 'sent'],
    [{ code: 'ETIMEDOUT' }, 'temporary_error'],
    [{ responseCode: 451 }, 'temporary_error'],
    [{ responseCode: 535, code: 'EAUTH' }, 'temporary_error'],
    [{ responseCode: 550, code: 'EENVELOPE' }, 'permanent_error'],
  ])('%j gives %s', async (error, outcome) => {
    expect((await sendWith(error)).outcome).toBe(outcome);
  });
});

describe('unsubscribe token', () => {
  it('gives the channel back, and refuses a changed token or another secret', () => {
    const token = signUnsubscribeToken(12, 'secret');
    expect(verifyUnsubscribeToken(token, 'secret')).toBe(12);
    expect(verifyUnsubscribeToken(token, 'other')).toBeUndefined();
    const forged = Buffer.from('{"c":13}').toString('base64url');
    expect(verifyUnsubscribeToken(`${forged}.${token.split('.')[1]}`, 'secret')).toBeUndefined();
    for (const bad of ['', 'x', 'a.b', `${token}.x`]) {
      expect(verifyUnsubscribeToken(bad, 'secret')).toBeUndefined();
    }
  });

  it('masks addresses', () => {
    expect(maskAddress('office@sharmabuilders.in')).toBe('o***@sharmabuilders.in');
    expect(maskAddress('+919876543210')).toBe('+91******3210');
  });
});
