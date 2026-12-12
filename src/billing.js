// Everything that touches Stripe lives here.
import Stripe from 'stripe';
import { db, save, logActivity, clientByCustomer } from './store.js';
import {
  LANGUAGES, BANDS, RUSH, CREDIT_PACKS, allLookupKeys,
  meterEventName, priceLookupKey, RUSH_EVENT, RUSH_LOOKUP,
} from './config.js';

let _stripe = null;
export function stripe() {
  if (!_stripe) {
    if (!process.env.STRIPE_SECRET_KEY) throw new Error('STRIPE_SECRET_KEY is not set');
    _stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  }
  return _stripe;
}

// ---------- Catalog (prices are the source of truth for rates) ----------

let priceCache = null;
export async function getPrices() {
  if (priceCache) return priceCache;
  const keys = allLookupKeys();
  const map = {};
  for (let i = 0; i < keys.length; i += 10) {
    const res = await stripe().prices.list({ lookup_keys: keys.slice(i, i + 10), active: true, limit: 100 });
    for (const p of res.data) map[p.lookup_key] = p;
  }
  const missing = keys.filter((k) => !map[k]);
  if (missing.length) throw new Error(`Stripe catalog incomplete (missing ${missing.join(', ')}). Run: npm run setup:stripe`);
  priceCache = map;
  return map;
}

const centsOf = (price) => Number(price.unit_amount_decimal ?? price.unit_amount);

export async function rateTable() {
  const prices = await getPrices();
  const rates = {};
  for (const lang of Object.keys(LANGUAGES)) {
    rates[lang] = {};
    for (const band of Object.keys(BANDS)) rates[lang][band] = centsOf(prices[priceLookupKey(lang, band)]);
  }
  return { perSecondCents: rates, rushCents: centsOf(prices[RUSH_LOOKUP]) };
}

// ---------- Onboarding ----------

export async function createClientCheckout(client) {
  const s = stripe();
  const clock = await s.testHelpers.testClocks.create({
    frozen_time: Math.floor(Date.now() / 1000),
    name: `${client.company} (demo clock)`,
  });
  const customer = await s.customers.create({
    name: client.company,
    email: client.email,
    test_clock: clock.id,
    address: client.country ? { country: client.country } : undefined,
    metadata: { clientId: client.id, app: 'dubmeter' },
  });
  client.testClockId = clock.id;
  client.stripeCustomerId = customer.id;

  const base = process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL
    || (process.env.RAILWAY_PUBLIC_DOMAIN && `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`) || 'http://localhost:3000';
  const common = {
    customer: customer.id,
    success_url: `${base}/checkout/return?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/#/`,
    metadata: { clientId: client.id, pack: client.pack },
    // Indian export rules: cross-border charges need the buyer's name and full address.
    billing_address_collection: 'required',
    customer_update: { address: 'auto', name: 'auto' },
  };
  const pack = CREDIT_PACKS[client.pack];
  let session;
  if (pack) {
    session = await s.checkout.sessions.create({
      ...common,
      mode: 'payment',
      line_items: [{
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: pack.payCents,
          product_data: { name: `DubMeter ${pack.name}`, description: pack.description },
        },
      }],
      // Save the card for the monthly usage invoices.
      payment_intent_data: { setup_future_usage: 'off_session', metadata: { clientId: client.id } },
      invoice_creation: { enabled: true, invoice_data: { description: 'Prepaid dubbing credit' } },
    });
  } else {
    session = await s.checkout.sessions.create({ ...common, mode: 'setup', currency: 'usd' });
  }
  client.checkoutSessionId = session.id;
  save();
  return session.url;
}

// Idempotent: called from the Checkout return page AND the webhook.
export async function activateFromCheckout(sessionId, source) {
  const s = stripe();
  const session = await s.checkout.sessions.retrieve(sessionId, { expand: ['setup_intent', 'payment_intent'] });
  const client = db.clients[session.metadata?.clientId];
  if (!client) throw new Error('Unknown client for this Checkout session');
  if (session.status !== 'complete') return client;

  const pm = session.setup_intent?.payment_method || session.payment_intent?.payment_method;
  return activateClient(client, typeof pm === 'string' ? pm : pm?.id, source);
}

// Card default + credit grants + usage subscription. Idempotent.
export async function activateClient(client, pmId, source) {
  const s = stripe();
  await ensureExportAddress(client, pmId, source);
  if (pmId && client.defaultPaymentMethod !== pmId) {
    await s.customers.update(client.stripeCustomerId, { invoice_settings: { default_payment_method: pmId } });
    client.defaultPaymentMethod = pmId;
    logActivity(client.id, source, 'Card saved for monthly usage invoices');
  }

  const pack = CREDIT_PACKS[client.pack];
  if (pack && !client.creditGranted) {
    const scope = { scope: { price_type: 'metered' } };
    await s.billing.creditGrants.create({
      customer: client.stripeCustomerId,
      name: `${pack.name} (paid)`,
      category: 'paid',
      amount: { type: 'monetary', monetary: { value: pack.payCents, currency: 'usd' } },
      applicability_config: scope,
      metadata: { clientId: client.id },
    }, { idempotencyKey: `grant-paid-${client.id}` });
    if (pack.bonusCents) {
      await s.billing.creditGrants.create({
        customer: client.stripeCustomerId,
        name: `${pack.name} (bonus)`,
        category: 'promotional',
        amount: { type: 'monetary', monetary: { value: pack.bonusCents, currency: 'usd' } },
        applicability_config: scope,
        priority: 10, // spend bonus credit after paid credit (lower number = used first)
        metadata: { clientId: client.id },
      }, { idempotencyKey: `grant-bonus-${client.id}` });
    }
    client.creditGranted = true;
    logActivity(client.id, source, `Credit grants created: $${(pack.payCents + pack.bonusCents) / 100} for metered dubbing`);
  }

  if (!client.subscriptionId) {
    const prices = await getPrices();
    const items = [{ price: prices[RUSH_LOOKUP].id }];
    for (const lang of client.languages) {
      for (const band of Object.keys(BANDS)) items.push({ price: prices[priceLookupKey(lang, band)].id });
    }
    const sub = await s.subscriptions.create({
      customer: client.stripeCustomerId,
      items,
      default_payment_method: pmId,
      metadata: { clientId: client.id },
    }, { idempotencyKey: `sub-${client.id}` });
    client.subscriptionId = sub.id;
    client.status = 'active';
    logActivity(client.id, source, `Usage subscription started (${items.length} metered prices)`);
  }
  save();
  return client;
}

// Charges from an Indian Stripe account to buyers abroad are declined without the
// customer's name and address, so copy them from the card if Checkout didn't.
async function ensureExportAddress(client, pmId, source) {
  const s = stripe();
  const customer = await s.customers.retrieve(client.stripeCustomerId);
  if (customer.address?.line1) return;
  const pm = pmId ? await s.paymentMethods.retrieve(pmId) : null;
  const addr = pm?.billing_details?.address;
  if (!addr?.line1) {
    logActivity(client.id, source, 'Warning: no billing address on file; export charges will be declined');
    return;
  }
  await s.customers.update(client.stripeCustomerId, {
    address: { line1: addr.line1, line2: addr.line2 || undefined, city: addr.city, state: addr.state, postal_code: addr.postal_code, country: addr.country },
    name: customer.name || pm.billing_details.name || client.company,
  });
  logActivity(client.id, source, 'Billing address saved on the customer (required for export payments)');
}

// Add metered prices when a client orders a language they did not pick at signup.
export async function ensureLanguages(client, langs) {
  const missing = langs.filter((l) => !client.languages.includes(l));
  if (!missing.length) return;
  const prices = await getPrices();
  for (const lang of missing) {
    for (const band of Object.keys(BANDS)) {
      await stripe().subscriptionItems.create({
        subscription: client.subscriptionId,
        price: prices[priceLookupKey(lang, band)].id,
      }, { idempotencyKey: `si-${client.id}-${lang}-${band}` });
    }
    client.languages.push(lang);
    logActivity(client.id, 'app', `Added ${LANGUAGES[lang].name} prices to the subscription`);
  }
  save();
}

// ---------- Usage ----------

export async function clockNow(client) {
  if (!client.testClockId) return Math.floor(Date.now() / 1000);
  const clock = await stripe().testHelpers.testClocks.retrieve(client.testClockId);
  return clock.frozen_time;
}

// lines: [{ lang|null, band|'rush', seconds, identifier }]
export async function reportUsage(client, lines) {
  const timestamp = await clockNow(client);
  for (const line of lines) {
    if (!line.seconds) continue;
    const event_name = line.band === 'rush' ? RUSH_EVENT : meterEventName(line.lang, line.band);
    await stripe().billing.meterEvents.create({
      event_name,
      identifier: line.identifier, // Stripe dedupes on this, so a retry never double-bills
      timestamp,
      payload: { stripe_customer_id: client.stripeCustomerId, value: String(line.seconds) },
    });
    line.eventName = event_name;
  }
  return timestamp;
}

// ---------- Month close (test clock) ----------

export async function closeMonth(client) {
  const s = stripe();
  const sub = await s.subscriptions.retrieve(client.subscriptionId);
  const periodEnd = sub.items.data[0]?.current_period_end ?? sub.current_period_end;
  // Past period end, plus the 1h draft window, so the invoice finalizes and is charged.
  const target = periodEnd + 2 * 3600;
  await s.testHelpers.testClocks.advance(client.testClockId, { frozen_time: target });
  client.clockAdvancing = true;
  save();
  logActivity(client.id, 'app', `Test clock advancing to ${new Date(target * 1000).toUTCString()} to close the month`);
}

// ---------- Invoice reactions (webhook + reconcile fallback) ----------

export function onInvoicePaid(invoice, source) {
  const client = clientByCustomer(invoice.customer);
  if (!client) return;
  client.invoices ??= {};
  const already = client.invoices[invoice.id]?.status === 'paid';
  client.invoices[invoice.id] = {
    id: invoice.id, number: invoice.number, status: 'paid', total: invoice.total,
    amountPaid: invoice.amount_paid, hostedUrl: invoice.hosted_invoice_url,
    periodEnd: invoice.period_end, billingReason: invoice.billing_reason,
  };
  if (already) return save();
  if (invoice.billing_reason !== 'subscription_cycle') {
    logActivity(client.id, source, `Invoice ${invoice.number || invoice.id} paid ($${(invoice.amount_paid / 100).toFixed(2)})`);
    return save();
  }
  const jobs = Object.values(db.jobs).filter(
    (j) => j.clientId === client.id && j.status === 'delivered' && j.deliveredClock <= invoice.period_end,
  );
  for (const j of jobs) {
    j.status = 'paid';
    j.invoiceId = invoice.id;
    j.paidAt = Date.now();
  }
  logActivity(
    client.id, source,
    `Invoice ${invoice.number} paid: $${(invoice.amount_paid / 100).toFixed(2)} charged to card. ` +
    `${jobs.length} job(s) unlocked for download.`,
    { invoiceId: invoice.id },
  );
  save();
}

export function onInvoiceEvent(type, invoice, source) {
  const client = clientByCustomer(invoice.customer);
  if (!client) return;
  const msg = {
    'invoice.created': `Draft invoice created for the period`,
    'invoice.finalized': `Invoice ${invoice.number} finalized: total $${(invoice.total / 100).toFixed(2)}, due $${(invoice.amount_due / 100).toFixed(2)}`,
    'invoice.payment_failed': `Payment failed for invoice ${invoice.number}`,
  }[type];
  if (msg) logActivity(client.id, source, msg);
}

// Pull invoices directly, in case a webhook was missed during the demo.
export async function reconcile(client) {
  if (!client.stripeCustomerId) return;
  const s = stripe();
  if (client.clockAdvancing && client.testClockId) {
    const clock = await s.testHelpers.testClocks.retrieve(client.testClockId);
    if (clock.status === 'ready') {
      client.clockAdvancing = false;
      logActivity(client.id, 'stripe', 'Test clock ready: month closed');
    }
  }
  const invoices = await s.invoices.list({ customer: client.stripeCustomerId, limit: 10 });
  for (const inv of invoices.data) {
    if (inv.status === 'paid' && client.invoices?.[inv.id]?.status !== 'paid') onInvoicePaid(inv, 'reconcile');
  }
  save();
  return invoices.data;
}

// ---------- Dashboard summary ----------

export async function billingSummary(client) {
  const s = stripe();
  const out = { creditBalanceCents: null, preview: null, invoices: [], clock: null };
  if (!client.stripeCustomerId) return out;
  const [balance, clock, invoices] = await Promise.all([
    s.billing.creditBalanceSummaries.retrieve({
      customer: client.stripeCustomerId,
      filter: { type: 'applicability_scope', applicability_scope: { price_type: 'metered' } },
    }).catch(() => null),
    client.testClockId ? s.testHelpers.testClocks.retrieve(client.testClockId) : null,
    reconcile(client),
  ]);
  out.creditBalanceCents = balance?.balances?.[0]?.available_balance?.monetary?.value ?? 0;
  out.clock = clock && { status: clock.status, frozenTime: clock.frozen_time };
  out.invoices = (invoices || []).map((i) => ({
    id: i.id, number: i.number, status: i.status, total: i.total, amountDue: i.amount_due,
    amountPaid: i.amount_paid, hostedUrl: i.hosted_invoice_url, pdf: i.invoice_pdf,
    created: i.created, billingReason: i.billing_reason,
  }));
  if (client.subscriptionId && clock?.status !== 'advancing') {
    try {
      const p = await s.invoices.createPreview({ customer: client.stripeCustomerId, subscription: client.subscriptionId });
      out.preview = {
        periodEnd: p.period_end,
        subtotal: p.subtotal,
        total: p.total,
        amountDue: p.amount_due,
        lines: p.lines.data.filter((l) => l.amount !== 0).map((l) => ({
          description: l.description, quantity: l.quantity, amount: l.amount,
        })),
      };
    } catch (e) {
      out.previewError = e.message;
    }
  }
  return out;
}

// ---------- Credit note when a delivered line fails QC after billing ----------

export async function creditSegment(client, job, lang, seg) {
  const cents = Math.round(seg.billedSeconds * seg.billedRateCents);
  const description = `QC reversal: ${LANGUAGES[lang].name} line ${seg.idx + 1} (${seg.billedSeconds}s, ${BANDS[seg.band].label}) in "${job.title}"`;
  if (cents <= 0) return { type: 'none', cents: 0 };
  try {
    const note = await stripe().creditNotes.create({
      invoice: job.invoiceId,
      lines: [{ type: 'custom_line_item', description, quantity: 1, unit_amount: cents }],
      credit_amount: cents,
      reason: 'product_unsatisfactory',
      memo: 'Line rejected by QC after delivery. Credited to your balance automatically.',
      metadata: { jobId: job.id, lang, segment: String(seg.idx) },
    });
    return { type: 'credit_note', id: note.id, number: note.number, cents, pdf: note.pdf };
  } catch (e) {
    // e.g. the invoice was fully covered by prepaid credit: fall back to a balance credit.
    const txn = await stripe().customers.createBalanceTransaction(client.stripeCustomerId, {
      amount: -cents, currency: 'usd', description,
    });
    return { type: 'balance_credit', id: txn.id, cents, note: e.message };
  }
}

export { RUSH, BANDS, LANGUAGES };
