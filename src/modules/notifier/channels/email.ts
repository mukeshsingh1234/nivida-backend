import type { EmailMessage, Mailer } from '../../../shared/email/mailer';
import type {
  AlertChannel,
  AlertMessage,
  DigestMessage,
  SendResult,
  TenderMessage,
  UnsubscribeLinks,
} from './alert-channel';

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

const link = (url: string, label: string) => `<a href="${escapeHtml(url)}">${label}</a>`;

/** RFC 8058: Gmail and Yahoo show their own Unsubscribe button. */
const unsubscribeHeaders = ({ oneClickUrl }: UnsubscribeLinks) => ({
  'List-Unsubscribe': `<${oneClickUrl}>`,
  'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
});

/** The lines of one tender below its title. */
function describe(tender: TenderMessage) {
  return {
    facts: [
      tender.department,
      tender.value === null ? null : formatValue(tender.value),
      tender.closingAt && `Closes ${IST.format(tender.closingAt)}`,
    ].filter((fact): fact is string => !!fact),
    why: tender.reasons.length > 0 ? `Why it fits: ${tender.reasons.join(', ')}` : null,
    changed: tender.change === null ? null : `What changed: ${tender.change}`,
  };
}

export function renderEmail(message: AlertMessage) {
  const { facts, why, changed } = describe(message);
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
    headers: unsubscribeHeaders(message),
  };
}

export function renderDigest(digest: DigestMessage) {
  const changes = digest.tenders.filter(({ change }) => change !== null).length;
  const counts = [
    [digest.tenders.length - changes, 'new'],
    [changes, 'changed'],
  ] as const;
  const summary =
    digest.more > 0
      ? `${digest.tenders.length + digest.more} new or changed`
      : counts
          .filter(([count]) => count > 0)
          .map(([count, label]) => `${count} ${label}`)
          .join(', ');
  const subject = `Your tenders today: ${summary}`;
  const more = digest.more > 0 ? `${digest.more} more on your dashboard` : 'Open your dashboard';

  const text = [
    subject,
    ...digest.tenders.flatMap((tender, index) => {
      const { facts, why, changed } = describe(tender);
      return [
        '',
        `${index + 1}. ${tender.title}`,
        ...[changed, ...facts, why].filter((line) => line !== null),
        `Open: ${tender.tenderUrl}`,
        `Relevant: ${tender.relevantUrl}`,
        `Not relevant: ${tender.notRelevantUrl}`,
      ];
    }),
    '',
    `${more}: ${digest.dashboardUrl}`,
    '',
    `Unsubscribe from Nivida alerts: ${digest.unsubscribeUrl}`,
  ].join('\n');

  const html = [
    '<div style="font-family:sans-serif;font-size:15px;line-height:22px;max-width:560px">',
    `<h1 style="font-size:20px;line-height:28px">${subject}</h1>`,
    ...digest.tenders.map((tender) => {
      const { facts, why, changed } = describe(tender);
      return [
        `<h2 style="font-size:16px;line-height:22px;margin:24px 0 0">${link(tender.tenderUrl, escapeHtml(tender.title))}</h2>`,
        changed ? `<p style="margin:4px 0"><strong>${escapeHtml(changed)}</strong></p>` : '',
        `<p style="margin:4px 0">${facts.map(escapeHtml).join('<br>')}</p>`,
        why ? `<p style="margin:4px 0">${escapeHtml(why)}</p>` : '',
        `<p style="margin:4px 0">${link(tender.relevantUrl, 'Relevant')} &nbsp; ${link(tender.notRelevantUrl, 'Not relevant')}</p>`,
      ].join('\n');
    }),
    `<p style="margin-top:24px">${link(digest.dashboardUrl, more)}</p>`,
    `<p style="font-size:13px">${link(digest.unsubscribeUrl, 'Unsubscribe from Nivida alerts')}</p>`,
    '</div>',
  ].join('\n');
  return { subject, text, html, headers: unsubscribeHeaders(digest) };
}

async function deliver(mailer: Mailer, email: EmailMessage): Promise<SendResult> {
  try {
    await mailer.send(email);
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
}

export function createEmailChannel(mailer: Mailer): AlertChannel {
  return {
    type: 'email',
    send: (address, message) => deliver(mailer, { to: address, ...renderEmail(message) }),
    sendDigest: (address, digest) => deliver(mailer, { to: address, ...renderDigest(digest) }),
  };
}
