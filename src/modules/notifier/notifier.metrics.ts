import { Counter, Histogram } from 'prom-client';
import type { Registry } from 'prom-client';

/** The notifier metrics of metrics-and-alerts.md (Module metrics). */
export type NotifierMetrics = {
  sent: Counter<'channel' | 'outcome'>;
  dead: Counter<'channel'>;
  retries: Counter<'channel'>;
  delay: Histogram<'channel'>;
};

export function createNotifierMetrics(registry: Registry): NotifierMetrics {
  return {
    sent: new Counter({
      name: 'nivida_alerts_sent_total',
      help: 'Alerts handed to WhatsApp or email; outcome is sent or failed',
      labelNames: ['channel', 'outcome'],
      registers: [registry],
    }),
    dead: new Counter({
      name: 'nivida_alerts_dead_total',
      help: 'Alerts that gave up after all retries',
      labelNames: ['channel'],
      registers: [registry],
    }),
    retries: new Counter({
      name: 'nivida_alert_retries_total',
      help: 'Retry attempts',
      labelNames: ['channel'],
      registers: [registry],
    }),
    delay: new Histogram({
      name: 'nivida_alert_delay_seconds',
      help: 'Tender published to alert sent',
      labelNames: ['channel'],
      buckets: [60, 300, 600, 900, 1800, 3600, 7200, 21_600],
      registers: [registry],
    }),
  };
}
