/** Display and company names only the platform may use: nobody may pose as FreightConnect support/admin/staff. */
// Common look-alikes -> ASCII (Cyrillic, Greek, digits). NFKC already folds full-width and similar forms.
const LOOKALIKE = { а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ɡ: 'g', ο: 'o', α: 'a', ε: 'e', ι: 'i', ν: 'v', 0: 'o', 1: 'l', 3: 'e', 5: 's' };
const OFFICIAL = ['support', 'admin', 'team', 'official', 'help'];

const BRAND_WORDS = ['freight', 'connect', 'support', 'admin', 'official'];
// Letters (any script), digits, spaces and . ' -  — the only characters allowed in a roster driver name.
const NAME_CHARS = /^[\p{L}\p{N} .'-]+$/u;

const isReservedName = (name) => {
  if (typeof name !== 'string') return false;
  const base = name.normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '').replace(/[^\p{L}\p{N}]/gu, '');
  const s = base.replace(/./gu, (c) => LOOKALIKE[c] || c);
  // Mixed alphabets (Latin + another script) cannot be a real look-alike map's job: the map can never be complete.
  if (/\p{L}/u.test(base.replace(/\p{Script=Latin}/gu, '')) && /\p{Script=Latin}/u.test(base)) {
    const latinOnly = base.replace(/[^\p{Script=Latin}]/gu, '');
    if ([latinOnly, s].some((t) => BRAND_WORDS.some((w) => t.includes(w)))) return true;
  }
  // '1' maps to 'l'; also test the 'i' reading so "FreightConnect" written with a digit one is caught either way.
  return [s, s.replace(/l/g, 'i')].some((t) => t.includes('freightconnect') && (t === 'freightconnect' || OFFICIAL.some((w) => t.includes(w))));
};

/** Name text safe to embed in a system notice: plain characters only, one line, max 60 chars. */
const cleanNameForNotice = (name) => String(name ?? '').replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '')
  .replace(/[^\p{L}\p{N} .'-]/gu, '').trim().slice(0, 60).trim() || 'A driver';

module.exports = { isReservedName, cleanNameForNotice, NAME_CHARS };
