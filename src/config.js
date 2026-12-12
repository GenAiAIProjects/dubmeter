// Single source of truth for languages, pricing bands and Stripe naming.
// Prices themselves live in Stripe (looked up by lookup_key); the cents here are
// only used by scripts/setup-stripe.js to create them.

export const APP_NAME = 'DubMeter';

export const SOURCE_LANG = 'en-IN';

export const LANGUAGES = {
  'hi-IN': { name: 'Hindi', short: 'hi' },
  'ta-IN': { name: 'Tamil', short: 'ta' },
  'bn-IN': { name: 'Bengali', short: 'bn' },
  'te-IN': { name: 'Telugu', short: 'te' },
};

// Billed per second of finished (delivered) audio, so invoices are exact.
export const BANDS = {
  new: { label: 'New speech', cents: 7, blurb: 'Translated and voiced from scratch' },
  partial: { label: 'Partial match (85-99%)', cents: 3, blurb: 'Close to an approved line from an earlier episode' },
  memory: { label: 'Dub memory (100% match)', cents: 1, blurb: 'Identical to an approved line: reused, no new work' },
};

export const RUSH = { label: 'Rush delivery surcharge', cents: 3 };

// Similarity at or above this (and below 1) counts as a partial match.
export const PARTIAL_THRESHOLD = 0.85;

export const CREDIT_PACKS = {
  none: null,
  season: {
    name: 'Season pack',
    payCents: 30000,
    bonusCents: 6000,
    description: 'Pay $300, get $360 of dubbing credit',
  },
};

export const meterEventName = (lang, band) => `dub_${LANGUAGES[lang].short}_${band}_seconds`;
export const priceLookupKey = (lang, band) => `dub_${LANGUAGES[lang].short}_${band}_v1`;
export const RUSH_EVENT = 'dub_rush_seconds';
export const RUSH_LOOKUP = 'dub_rush_v1';

export function allLookupKeys() {
  const keys = [RUSH_LOOKUP];
  for (const lang of Object.keys(LANGUAGES)) {
    for (const band of Object.keys(BANDS)) keys.push(priceLookupKey(lang, band));
  }
  return keys;
}
