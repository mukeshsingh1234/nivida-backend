/** ISO 8601 in UTC without milliseconds, as in api-contracts.md (Common rules): 2026-12-20T09:30:00Z. */
export function toIsoUtc(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
