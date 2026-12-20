import type { EmailMessage, Mailer } from '../../src/shared/email/mailer';

/** Keeps sent emails in memory instead of sending them. */
export class FakeMailer implements Mailer {
  readonly sent: EmailMessage[] = [];
  failNext = false;

  send(message: EmailMessage): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error('SMTP 421 service not available'));
    }
    this.sent.push(message);
    return Promise.resolve();
  }

  /** The 6-digit code in the last email to this address. */
  lastCodeFor(email: string): string {
    const message = [...this.sent].reverse().find((m) => m.to === email);
    const code = message && /\b(\d{6})\b/.exec(message.text)?.[1];
    if (!code) throw new Error(`no code was sent to ${email}`);
    return code;
  }
}
