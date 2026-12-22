import { CronExpressionParser } from 'cron-parser';

/** The first time after `after` that a schedule fires. Schedules are 5-field cron in UTC. */
export function nextRunAt(schedule: string, after: Date): Date {
  return CronExpressionParser.parse(schedule, { currentDate: after, tz: 'UTC' }).next().toDate();
}
