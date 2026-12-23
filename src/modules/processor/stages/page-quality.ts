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

/** Whether the text layer of a page is no use, so that the page has to be read with OCR. */
export function needsOcr(text: string): boolean {
  return text.replace(/\s/g, '').length < MIN_PAGE_CHARS || isOldHindiFont(text);
}

/** Text of an old Hindi font: the page shows Hindi, but the file holds Latin letters. */
export function isOldHindiFont(text: string): boolean {
  const words = text.split(/\s+/).filter(Boolean);
  const hits = words.filter((word) => OLD_FONT_WORDS.has(word)).length;
  return hits >= MIN_OLD_FONT_WORDS && hits / words.length >= MIN_OLD_FONT_SHARE;
}
