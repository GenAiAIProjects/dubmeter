import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { db, save, newId, logActivity, MEDIA_DIR, UPLOAD_DIR } from './store.js';
import { LANGUAGES, BANDS, RUSH, CREDIT_PACKS, APP_NAME, PARTIAL_THRESHOLD } from './config.js';
import {
  stripe, rateTable, createClientCheckout, activateFromCheckout, billingSummary,
  closeMonth, onInvoicePaid, onInvoiceEvent,
} from './billing.js';
import { createJob, approveQuote, decide, approvePassing, deliver, dispute } from './jobs.js';

const app = express();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------- Stripe webhook (raw body, before express.json) ----------

app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;
  try {
    event = stripe().webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (e) {
    console.error('Webhook signature failed:', e.message);
    return res.status(400).send(`Webhook Error: ${e.message}`);
  }
  if (db.processedEvents.includes(event.id)) return res.json({ received: true, duplicate: true });
  try {
    const obj = event.data.object;
    switch (event.type) {
      case 'checkout.session.completed':
        if (obj.metadata?.clientId) await activateFromCheckout(obj.id, 'webhook');
        break;
      case 'invoice.paid':
        onInvoicePaid(obj, 'webhook');
        break;
      case 'invoice.created':
      case 'invoice.finalized':
      case 'invoice.payment_failed':
        onInvoiceEvent(event.type, obj, 'webhook');
        break;
      case 'test_helpers.test_clock.ready': {
        const client = Object.values(db.clients).find((c) => c.testClockId === obj.id);
        if (client?.clockAdvancing) {
          client.clockAdvancing = false;
          logActivity(client.id, 'webhook', 'Test clock ready: month closed');
        }
        break;
      }
    }
    db.processedEvents.push(event.id);
    db.processedEvents = db.processedEvents.slice(-1000);
    save();
    res.json({ received: true });
  } catch (e) {
    console.error(`Webhook ${event.type} handler failed:`, e);
    res.status(500).send(e.message); // Stripe will retry
  }
});

app.use(express.json());
app.use('/media', express.static(MEDIA_DIR, { maxAge: '1h' }));
app.use(express.static(path.join(ROOT, 'public')));

const wrap = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((e) => {
    console.error(e);
    res.status(e.status || 400).json({ error: e.message });
  });

const notFound = (what) => Object.assign(new Error(`${what} not found`), { status: 404 });
const MAX_JOBS_PER_CLIENT = Number(process.env.MAX_JOBS_PER_CLIENT) || 10;

// No logins: each client has a secret access token, kept by the browser that created it.
function tokenOk(client, req) {
  const given = req.get('x-client-token') || req.query.t || '';
  if (!client?.accessToken || !given) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(client.accessToken);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Resolves req.client (and req.job for /api/jobs/:id routes) and checks the token.
function requireClient(req, res, next) {
  const job = req.params.jobId ? db.jobs[req.params.jobId] : null;
  if (req.params.jobId && !job) return res.status(404).json({ error: 'Job not found' });
  const client = db.clients[job ? job.clientId : req.params.id];
  if (!client) return res.status(404).json({ error: 'Client not found' });
  if (!tokenOk(client, req)) return res.status(403).json({ error: 'This client belongs to another browser. Open it with its access link.' });
  req.client = client;
  req.job = job;
  next();
}

// ---------- Catalog ----------

app.get('/api/catalog', wrap(async (req, res) => {
  const rates = await rateTable();
  res.json({
    appName: APP_NAME, languages: LANGUAGES, bands: BANDS, rush: RUSH,
    packs: CREDIT_PACKS, partialThreshold: PARTIAL_THRESHOLD, ...rates,
  });
}));

// ---------- Clients ----------

app.post('/api/clients', wrap(async (req, res) => {
  const { company, email, country, languages, pack } = req.body;
  if (!company || !email) throw new Error('Company and email are required');
  const langs = (languages || []).filter((l) => LANGUAGES[l]);
  if (!langs.length) throw new Error('Pick at least one language');
  if (!(pack in CREDIT_PACKS)) throw new Error('Unknown pack');
  const client = {
    id: newId('cli'), company, email, country: country || null, languages: langs, pack,
    status: 'pending_checkout', createdAt: Date.now(), invoices: {},
    accessToken: crypto.randomBytes(18).toString('base64url'),
  };
  db.clients[client.id] = client;
  save();
  const url = await createClientCheckout(client);
  logActivity(client.id, 'app', `Client created. Sent to Stripe Checkout (${pack === 'none' ? 'save card' : CREDIT_PACKS[pack].name})`);
  res.json({ id: client.id, token: client.accessToken, company: client.company, checkoutUrl: url });
}));

app.get('/checkout/return', async (req, res) => {
  try {
    const client = await activateFromCheckout(req.query.session_id, 'checkout-return');
    res.redirect(`/#/client/${client.id}`);
  } catch (e) {
    console.error(e);
    res.status(400).send(`Could not complete onboarding: ${e.message}`);
  }
});

app.get('/api/clients/:id', requireClient, wrap(async (req, res) => {
  const client = req.client;
  const billing = await billingSummary(client);
  const jobs = Object.values(db.jobs)
    .filter((j) => j.clientId === client.id)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(({ id, title, status, languages, rush, createdAt, quote, billed }) => ({
      id, title, status, languages, rush, createdAt, quoteCents: quote?.totalCents, billedCents: billed?.totalCents,
    }));
  const memory = db.memory.filter((m) => m.clientId === client.id);
  const { accessToken, ...publicClient } = client;
  res.json({
    client: publicClient,
    billing,
    jobs,
    memory: { active: memory.filter((m) => m.active).length, total: memory.length },
    activity: db.activity.filter((a) => a.clientId === client.id).slice(0, 40),
  });
}));

app.post('/api/clients/:id/close-month', requireClient, wrap(async (req, res) => {
  const client = req.client;
  if (!client.subscriptionId) throw new Error('Client has no subscription yet');
  await closeMonth(client);
  res.json({ ok: true });
}));

// ---------- Jobs ----------

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, `${newId('up')}${path.extname(file.originalname).toLowerCase() || '.mp4'}`),
  }),
  limits: { fileSize: 18 * 1024 * 1024 }, // Gemini inline limit is 20 MB per request
  fileFilter: (req, file, cb) => cb(null, /^(video|audio)\//.test(file.mimetype)),
});

app.post('/api/clients/:id/jobs', requireClient, (req, res, next) => {
  const count = Object.values(db.jobs).filter((j) => j.clientId === req.client.id).length;
  if (count >= MAX_JOBS_PER_CLIENT) return res.status(429).json({ error: `Demo limit: ${MAX_JOBS_PER_CLIENT} jobs per client. Start a new client to keep going.` });
  next();
}, upload.single('media'), wrap(async (req, res) => {
  const client = req.client;
  if (client.status !== 'active') throw new Error('Finish onboarding (save a card) before ordering');
  if (!req.file) throw new Error('Attach a video or audio file (max 18 MB)');
  const languages = [].concat(req.body.languages || []).flatMap((l) => l.split(',')).filter((l) => LANGUAGES[l]);
  if (!languages.length) throw new Error('Pick at least one language');
  // Names and terms for the speech model, e.g. "Northwind Academy, Priya". Remembered per client.
  const terms = String(req.body.terms || '').split(',').map((t) => t.trim().slice(0, 64)).filter(Boolean).slice(0, 50);
  client.terms = terms;
  const job = createJob(client, {
    terms,
    title: req.body.title,
    filePath: req.file.path,
    mimeType: req.file.mimetype,
    languages,
    rush: req.body.rush === 'true' || req.body.rush === 'on',
  });
  logActivity(client.id, 'app', `New job "${job.title}" (${languages.map((l) => LANGUAGES[l].name).join(', ')}${job.rush ? ', rush' : ''})`);
  res.json({ id: job.id });
}));

app.get('/api/jobs/:jobId', requireClient, wrap(async (req, res) => {
  const { job, client } = req;
  // Deep copy first: never strip fields from the stored job.
  const pub = JSON.parse(JSON.stringify(job));
  delete pub.videoFile;
  for (const L of Object.values(pub.langs || {})) {
    for (const l of L.lines) delete l.audioFile;
    delete L.mixFile;
  }
  res.json({ job: pub, client: { id: client.id, company: client.company } });
}));

app.post('/api/jobs/:jobId/approve-quote', requireClient, wrap(async (req, res) => {
  await approveQuote(req.client, req.job);
  res.json({ ok: true });
}));

app.post('/api/jobs/:jobId/decide', requireClient, wrap(async (req, res) => {
  const { job } = req;
  if (req.body.approvePassing) approvePassing(job);
  else decide(job, req.body.lang, Number(req.body.idx), req.body.decision);
  res.json({ ok: true });
}));

app.post('/api/jobs/:jobId/deliver', requireClient, wrap(async (req, res) => {
  await deliver(req.client, req.job);
  res.json({ ok: true });
}));

app.post('/api/jobs/:jobId/dispute', requireClient, wrap(async (req, res) => {
  const credit = await dispute(req.client, req.job, req.body.lang, Number(req.body.idx), req.body.reason);
  res.json({ ok: true, credit });
}));

// Final masters are released only once the invoice that billed them is paid.
app.get('/api/jobs/:jobId/download/:lang', requireClient, (req, res) => {
  const { job } = req;
  if (job.status !== 'paid') return res.status(402).send('Download unlocks when the invoice is paid.');
  const file = job.langs[req.params.lang]?.mixFile;
  if (!file) return res.status(404).send('No audio for that language');
  res.download(file, `${job.title.replace(/[^\w-]+/g, '_')}_${req.params.lang}.wav`);
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) return res.status(400).json({ error: err.message });
  next(err);
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`${APP_NAME} running on http://localhost:${port}`));
