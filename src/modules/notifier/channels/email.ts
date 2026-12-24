import type { Mailer } from '../../../shared/email/mailer';
import type { AlertChannel, AlertMessage, SendResult } from './alert-channel';

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** Rs 2.40 crore, Rs 85 lakh, Rs 45,000: as the web app writes amounts. */
export function formatValue(value: number): string {
  if (value >= 1e7) return `Rs ${(value / 1e7).toFixed(2)} crore`;
  if (value >= 1e5) return `Rs ${(value / 1e5).toFixed(2)} lakh`;
  return `Rs ${value.toLocaleString('en-IN')}`;
}

const IST = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});

export function renderEmail(message: AlertMessage) {
  const facts = [
    message.department,
    message.value === null ? null : formatValue(message.value),
    message.closingAt && `Closes ${IST.format(message.closingAt)}`,
  ].filter((fact): fact is string => !!fact);
  const why = message.reasons.length > 0 ? `Why it fits: ${message.reasons.join(', ')}` : null;
  const changed = message.change === null ? null : `What changed: ${message.change}`;

  const text = [
    message.title,
    ...(changed ? ['', changed, ''] : []),
    ...facts,
    ...(why ? ['', why] : []),
    '',
    `Open the tender: ${message.tenderUrl}`,
    '',
    'Does it fit your business?',
    `Relevant: ${message.relevantUrl}`,
    `Not relevant: ${message.notRelevantUrl}`,
    '',
    `Unsubscribe from Nivida alerts: ${message.unsubscribeUrl}`,
  ].join('\n');

  const link = (url: string, label: string) => `<a href="${escapeHtml(url)}">${label}</a>`;
  const html = [
    '<div style="font-family:sans-serif;font-size:15px;line-height:22px;max-width:560px">',
    `<h1 style="font-size:20px;line-height:28px">${escapeHtml(message.title)}</h1>`,
    changed ? `<p><strong>${escapeHtml(changed)}</strong></p>` : '',
    `<p>${facts.map(escapeHtml).join('<br>')}</p>`,
    why ? `<p>${escapeHtml(why)}</p>` : '',
    `<p>${link(message.tenderUrl, 'Open the tender')}</p>`,
    `<p>Does it fit your business? ${link(message.relevantUrl, 'Relevant')} &nbsp; ${link(message.notRelevantUrl, 'Not relevant')}</p>`,
    `<p style="font-size:13px">${link(message.unsubscribeUrl, 'Unsubscribe from Nivida alerts')}</p>`,
    '</div>',
  ].join('\n');

  // Titles can be very long, and a line break in a header is never wanted.
  const title = message.title.replace(/\s+/g, ' ').trim();
  return {
    subject: `${changed ? 'Tender changed' : 'New tender'}: ${title.length > 100 ? `${title.slice(0, 99)}…` : title}`,
    text,
    html,
    // RFC 8058: Gmail and Yahoo show their own Unsubscribe button.
    headers: {
      'List-Unsubscribe': `<${message.oneClickUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

export function createEmailChannel(mailer: Mailer): AlertChannel {
  return {
    type: 'email',
    async send(address, message): Promise<SendResult> {
      try {
        await mailer.send({ to: address, ...renderEmail(message) });
        return { outcome: 'sent' };
      } catch (error) {
        const {
          message: reason,
          responseCode,
          code,
        } = error as Error & { responseCode?: number; code?: string };
        // SMTP 5xx: the server will never take this message (RFC 5321, 4.2.1). EAUTH is our own
        // login to the server: the same alert goes through once that is fixed.
        const permanent = responseCode !== undefined && responseCode >= 500 && code !== 'EAUTH';
        return { outcome: permanent ? 'permanent_error' : 'temporary_error', error: reason };
      }
    },
  };
}
