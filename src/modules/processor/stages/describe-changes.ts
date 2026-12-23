import type { NormalizedTender, StoredTender, TenderChange } from '../processor.types';

const day = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'Asia/Kolkata',
});

/** What changed between two listings, in words a user understands. */
export function describeChanges(before: StoredTender, now: NormalizedTender): TenderChange[] {
  const changes: TenderChange[] = [];
  if (now.closingAt && before.closingAt?.getTime() !== now.closingAt.getTime()) {
    changes.push({
      field: 'closing_at',
      text: `closing date moved to ${day.format(now.closingAt)}`,
    });
  }
  if (before.title !== now.title) changes.push({ field: 'title', text: 'title changed' });
  if (before.organisation !== now.organisation) {
    changes.push({ field: 'organisation', text: `department is now ${now.organisation}` });
  }
  const added = now.documentUrls.filter((url) => !before.documentUrls.includes(url)).length;
  const removed = before.documentUrls.filter((url) => !now.documentUrls.includes(url)).length;
  if (added > 0) {
    changes.push({
      field: 'documents',
      text: added === 1 ? '1 new document' : `${added} new documents`,
    });
  } else if (removed > 0) {
    changes.push({ field: 'documents', text: 'documents removed' });
  }
  return changes;
}
