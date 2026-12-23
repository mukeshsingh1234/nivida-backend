/** A page with less is taken for a scan: a signature stamp or a page number is often its only text. */
const MIN_PAGE_CHARS = 100;

/**
 * Common Hindi words as they come out of a PDF typed in Kruti Dev or DevLys: ds is के, esa is में.
 * None of them is an English word.
 */
const OLD_FONT_WORDS = new Set(
  'dk dh ds dks ls esa gS gSa gksxk gksxh vkSj ;k ij rFkk fd fd;k tk;sxk tk;xh }kjk fufonk dk;Z fnukad Bsdsnkj foHkkx'.split(
    ' ',
  ),
);
const MIN_OLD_FONT_WORDS = 3;
const MIN_OLD_FONT_SHARE = 0.05;

/** Characters a PDF has no letter for. Many Hindi PDFs lose their vowel signs this way. */
const UNKNOWN_CHARS = /[\0\ufffd\p{Co}]/gu;
const MIN_UNKNOWN_CHARS = 3;
const MIN_UNKNOWN_SHARE = 0.02;

/** What is wrong with the text layer of a page, as it came out of the PDF (before cleanText). */
export function textProblem(raw: string): 'short' | 'unreadable' | null {
  const chars = raw.replace(/\s/g, '').length;
  const unknown = raw.match(UNKNOWN_CHARS)?.length ?? 0;
  const broken = unknown >= MIN_UNKNOWN_CHARS && unknown / chars >= MIN_UNKNOWN_SHARE;
  if (broken || isOldHindiFont(raw)) return 'unreadable';
  return chars < MIN_PAGE_CHARS ? 'short' : null;
}

/** Text of an old Hindi font: the page shows Hindi, but the file holds Latin letters. */
export function isOldHindiFont(text: string): boolean {
  const words = text.split(/\s+/).filter(Boolean);
  const hits = words.filter((word) => OLD_FONT_WORDS.has(word)).length;
  return hits >= MIN_OLD_FONT_WORDS && hits / words.length >= MIN_OLD_FONT_SHARE;
}
