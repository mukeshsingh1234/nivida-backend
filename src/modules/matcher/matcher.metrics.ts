import { Counter, Gauge, Histogram } from 'prom-client';
import type { Registry } from 'prom-client';

/** The matcher metrics of metrics-and-alerts.md (Module metrics). */
export type MatcherMetrics = {
  matches: Counter;
  candidates: Histogram;
  feedback: Counter<'relevant' | 'via'>;
};

/** relevantRatio is read on every scrape; undefined when nobody answered in the last 7 days. */
export function createMatcherMetrics(
  registry: Registry,
  relevantRatio: () => Promise<number | undefined>,
): MatcherMetrics {
  new Gauge({
    name: 'nivida_feedback_relevant_ratio',
    help: 'Share of feedback marked relevant over the last 7 days',
    registers: [registry],
    async collect() {
      const ratio = await relevantRatio().catch(() => undefined);
      if (ratio === undefined) this.remove();
      else this.set(ratio);
    },
  });
  return {
    matches: new Counter({
      name: 'nivida_matches_total',
      help: 'Tender and user pairs above the match threshold',
      registers: [registry],
    }),
    candidates: new Histogram({
      name: 'nivida_match_candidates',
      help: 'Users checked per tender before scoring',
      buckets: [1, 10, 50, 100, 500, 1000, 5000, 10_000],
      registers: [registry],
    }),
    feedback: new Counter({
      name: 'nivida_feedback_total',
      help: 'Feedback answers; via is app or link',
      labelNames: ['relevant', 'via'],
      registers: [registry],
    }),
  };
}
