/** Display and company names only the platform may use: nobody may pose as FreightConnect support/admin/staff. */
// Common look-alikes -> ASCII (Cyrillic, Greek, digits). NFKC already folds full-width and similar forms.
const LOOKALIKE = { а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ɡ: 'g', ο: 'o', α: 'a', ε: 'e', ι: 'i', ν: 'v', 0: 'o', 1: 'l', 3: 'e', 5: 's' };
const OFFICIAL = ['support', 'admin', 'team', 'official', 'help'];

const isReservedName = (name) => {
  if (typeof name !== 'string') return false;
  const s = name.normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '').replace(/[^\p{L}\p{N}]/gu, '')
    .replace(/./gu, (c) => LOOKALIKE[c] || c);
  // '1' maps to 'l'; also test the 'i' reading so "FreightConnect" written with a digit one is caught either way.
  return [s, s.replace(/l/g, 'i')].some((t) => t.includes('freightconnect') && (t === 'freightconnect' || OFFICIAL.some((w) => t.includes(w))));
};
module.exports = { isReservedName };
