import { createHash } from 'node:crypto';

import type { CollectedTender } from '../processor.schemas';
import type { NormalizedTender } from '../processor.types';

const clean = (text: string) => text.normalize('NFC').replace(/\s+/g, ' ').trim();

const IST_OFFSET_MIN = 5 * 60 + 30;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const TIME = String.raw`(?:[T\s,]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*([ap]\.?m\.?)?)?`;
const ZONE = String.raw`\s*(Z|[+-]\d{2}:?\d{2}|IST)?`;
/** 2026-12-30T15:00, with or without a time and a zone. */
const YEAR_FIRST = new RegExp(`^(\\d{4})-(\\d{1,2})-(\\d{1,2})${TIME}${ZONE}$`, 'i');
/** 30-Dec-2026 03:00 PM, 06/01/2027 11:00, 23.12.2026: Indian portals write the day first. */
const DAY_FIRST = new RegExp(
  `^(\\d{1,2})[-/. ]([a-z]+|\\d{1,2})[-/. ](\\d{4})${TIME}${ZONE}$`,
  'i',
);

/**
 * Reads a date as Indian portals write it. Without a zone it is IST; without a time it is the end
 * of that day, so a tender is never closed too early. Null when it cannot be read: never a guess.
 */
export function parsePortalDate(text: string): Date | null {
  const value = clean(text);
  const yearFirst = YEAR_FIRST.exec(value);
  const match = yearFirst ?? DAY_FIRST.exec(value);
  if (!match) return null;
  const [, first, middle, last, hourText, minuteText, secondText, half, zone] = match;

  const year = Number(yearFirst ? first : last);
  const day = Number(yearFirst ? last : first);
  const month = /^\d+$/.test(middle!)
    ? Number(middle)
    : MONTHS.indexOf(middle!.slice(0, 3).toLowerCase()) + 1;

  let [hour, minute, second] = [23, 59, 59];
  if (hourText !== undefined) {
    [hour, minute, second] = [Number(hourText), Number(minuteText), Number(secondText ?? 0)];
    if (half) {
      if (hour < 1 || hour > 12) return null;
      hour = (hour % 12) + (/^p/i.test(half) ? 12 : 0);
    }
  }
  if (hour > 23 || minute > 59 || second > 59) return null;

  const local = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  // Date.UTC rolls 31 February over to March; such a date is a mistake on the portal.
  if (local.getUTCMonth() !== month - 1 || local.getUTCDate() !== day) return null;
  return new Date(local.getTime() - offsetMinutes(zone) * 60_000);
}

function offsetMinutes(zone: string | undefined): number {
  if (!zone || /^ist$/i.test(zone)) return IST_OFFSET_MIN;
  if (/^z$/i.test(zone)) return 0;
  const sign = zone.startsWith('-') ? -1 : 1;
  const digits = zone.slice(1).replace(':', '');
  return sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2)));
}

/** State codes as in api-contracts.md ("UK", "UP"): ISO 3166-2:IN, with older names. */
const STATES: Record<string, string[]> = {
  AN: ['andaman and nicobar', 'andaman & nicobar'],
  AP: ['andhra pradesh'],
  AR: ['arunachal pradesh'],
  AS: ['assam'],
  BR: ['bihar'],
  CH: ['chandigarh'],
  CG: ['chhattisgarh', 'chattisgarh'],
  DH: ['dadra and nagar haveli', 'dadra & nagar haveli', 'daman and diu', 'daman & diu'],
  DL: ['delhi'],
  GA: ['goa'],
  GJ: ['gujarat'],
  HR: ['haryana'],
  HP: ['himachal pradesh'],
  JK: ['jammu and kashmir', 'jammu & kashmir'],
  JH: ['jharkhand'],
  KA: ['karnataka'],
  KL: ['kerala'],
  LA: ['ladakh'],
  LD: ['lakshadweep'],
  MP: ['madhya pradesh'],
  MH: ['maharashtra'],
  MN: ['manipur'],
  ML: ['meghalaya'],
  MZ: ['mizoram'],
  NL: ['nagaland'],
  OD: ['odisha', 'orissa'],
  PY: ['puducherry', 'pondicherry'],
  PB: ['punjab'],
  RJ: ['rajasthan'],
  SK: ['sikkim'],
  TN: ['tamil nadu', 'tamilnadu'],
  TS: ['telangana'],
  TR: ['tripura'],
  UP: ['uttar pradesh'],
  UK: ['uttarakhand', 'uttaranchal'],
  WB: ['west bengal'],
};

const STATE_PATTERNS = Object.entries(STATES).map(
  ([code, names]) => [code, new RegExp(`\\b(${names.join('|')})\\b`, 'i')] as const,
);

/** The one state an organisation names, otherwise null (central bodies, or two states). */
export function stateOf(organisation: string): string | null {
  const found = STATE_PATTERNS.filter(([, pattern]) => pattern.test(organisation));
  return found.length === 1 ? found[0]![0] : null;
}

/**
 * SHA-256 of title + organisation + value without case, spaces and punctuation. Letters keep their
 * vowel signs, so Hindi words stay different. Equal fingerprints are a hint, not proof, that two
 * tenders are the same (duplicate-detection.md).
 */
export function fingerprintOf(title: string, organisation: string, value: number | null): string {
  const strip = (text: string) =>
    text
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
  return createHash('sha256')
    .update([strip(title), strip(organisation), value ?? ''].join('|'))
    .digest('hex');
}

/** Stage 1 (processor.md): clean text, one date format, the state of the organisation. */
export function normalize(raw: CollectedTender): NormalizedTender {
  const title = clean(raw.title);
  const organisation = clean(raw.organisation);
  return {
    sourceId: raw.source_id,
    externalId: raw.external_id,
    title,
    organisation,
    state: stateOf(organisation),
    closingAt: raw.closing_at ? parsePortalDate(raw.closing_at) : null,
    fingerprint: fingerprintOf(title, organisation, null),
    url: raw.detail_url,
    documentUrls: [...new Set(raw.document_urls)],
    collectedAt: new Date(raw.collected_at),
  };
}
