import { Counter } from 'prom-client';
import type { Registry } from 'prom-client';

/** The accounts metrics of metrics-and-alerts.md (Module metrics). */
export type AccountsMetrics = {
  otpRequests: Counter<'outcome'>;
  logins: Counter<'outcome'>;
  unsubscribes: Counter<'channel' | 'via'>;
};

export function createAccountsMetrics(registry: Registry): AccountsMetrics {
  return {
    otpRequests: new Counter({
      name: 'nivida_otp_requests_total',
      help: 'OTP requests; outcome is sent or rate_limited',
      labelNames: ['outcome'],
      registers: [registry],
    }),
    logins: new Counter({
      name: 'nivida_logins_total',
      help: 'Logins; outcome is success, invalid or locked',
      labelNames: ['outcome'],
      registers: [registry],
    }),
    unsubscribes: new Counter({
      name: 'nivida_unsubscribes_total',
      help: 'Channels turned off, by channel and how',
      labelNames: ['channel', 'via'],
      registers: [registry],
    }),
  };
}
