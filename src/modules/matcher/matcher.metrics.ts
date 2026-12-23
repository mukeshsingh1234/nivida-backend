import { Counter } from 'prom-client';
import type { Registry } from 'prom-client';

/** The matcher metrics of metrics-and-alerts.md (Module metrics) that are recorded so far. */
export type MatcherMetrics = { feedback: Counter<'relevant' | 'via'> };

export function createMatcherMetrics(registry: Registry): MatcherMetrics {
  return {
    feedback: new Counter({
      name: 'nivida_feedback_total',
      help: 'Feedback answers; via is app or link',
      labelNames: ['relevant', 'via'],
      registers: [registry],
    }),
  };
}
