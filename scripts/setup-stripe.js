// Creates the Stripe catalog: one meter + product + metered price per
// (language, band), plus the rush surcharge. Safe to run more than once.
import 'dotenv/config';
import Stripe from 'stripe';
import {
  LANGUAGES, BANDS, RUSH, meterEventName, priceLookupKey, RUSH_EVENT, RUSH_LOOKUP,
} from '../src/config.js';

if (!process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_')) {
  console.error('Set STRIPE_SECRET_KEY to a sandbox/test key (sk_test_...) in .env first.');
  process.exit(1);
}
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const meters = new Map();
for await (const m of stripe.billing.meters.list({ limit: 100 })) {
  if (m.status === 'active') meters.set(m.event_name, m);
}

async function ensure({ eventName, lookupKey, meterName, productName, description, cents }) {
  let meter = meters.get(eventName);
  if (!meter) {
    meter = await stripe.billing.meters.create({
      display_name: meterName,
      event_name: eventName,
      default_aggregation: { formula: 'sum' },
      customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' },
      value_settings: { event_payload_key: 'value' },
    });
    console.log(`  + meter   ${eventName}`);
  }
  const existing = await stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1 });
  if (existing.data.length) {
    console.log(`  = price   ${lookupKey} (exists)`);
    return;
  }
  const product = await stripe.products.create({
    name: productName,
    description,
    unit_label: 'second',
    metadata: { app: 'dubmeter' },
  });
  await stripe.prices.create({
    product: product.id,
    currency: 'usd',
    unit_amount: cents,
    recurring: { interval: 'month', usage_type: 'metered', meter: meter.id },
    lookup_key: lookupKey,
    nickname: `${productName} ($${((cents * 60) / 100).toFixed(2)}/min)`,
  });
  console.log(`  + price   ${lookupKey}  ${cents}c/sec = $${((cents * 60) / 100).toFixed(2)}/min`);
}

console.log('Setting up DubMeter catalog in Stripe...');
for (const [lang, { name }] of Object.entries(LANGUAGES)) {
  for (const [band, b] of Object.entries(BANDS)) {
    await ensure({
      eventName: meterEventName(lang, band),
      lookupKey: priceLookupKey(lang, band),
      meterName: `${name} dubbing - ${b.label} (seconds)`,
      productName: `${name} dubbing - ${b.label}`,
      description: `${b.blurb}. Billed per second of finished ${name} audio.`,
      cents: b.cents,
    });
  }
}
await ensure({
  eventName: RUSH_EVENT,
  lookupKey: RUSH_LOOKUP,
  meterName: 'Rush delivery (seconds)',
  productName: RUSH.label,
  description: '24-hour turnaround. Applied per second of finished audio.',
  cents: RUSH.cents,
});
console.log('Done.');
