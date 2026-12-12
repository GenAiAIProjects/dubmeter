import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import path from 'node:path';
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
const getClient = (id) => db.clients[id] || (() => { throw notFound('Client'); })();
const getJob = (id) => db.jobs[id] || (() => { throw notFound('Job'); })();

// ---------- Catalog ----------

app.get('/api/catalog', wrap(async (req, res) => {
  const rates = await rateTable();
  res.json({
    appName: APP_NAME, languages: LANGUAGES, bands: BANDS, rush: RUSH,
    packs: CREDIT_PACKS, partialThreshold: PARTIAL_THRESHOLD, ...rates,
  });
}));

// ---------- Clients ----------

app.get('/api/clients', (req, res) => {
  res.json(Object.values(db.clients).sort((a, b) => b.createdAt - a.createdAt).map(({ id, company, country, status, languages }) => ({ id, company, country, status, languages })));
});

app.post('/api/clients', wrap(async (req, res) => {
  const { company, email, country, languages, pack } = req.body;
  if (!company || !email) throw new Error('Company and email are required');
  const langs = (languages || []).filter((l) => LANGUAGES[l]);
  if (!langs.length) throw new Error('Pick at least one language');
  if (!(pack in CREDIT_PACKS)) throw new Error('Unknown pack');
  const client = {
    id: newId('cli'), company, email, country: country || null, languages: langs, pack,
    status: 'pending_checkout', createdAt: Date.now(), invoices: {},
  };
  db.clients[client.id] = client;
  save();
  const url = await createClientCheckout(client);
  logActivity(client.id, 'app', `Client created. Sent to Stripe Checkout (${pack === 'none' ? 'save card' : CREDIT_PACKS[pack].name})`);
  res.json({ id: client.id, checkoutUrl: url });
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

app.get('/api/clients/:id', wrap(async (req, res) => {
  const client = getClient(req.params.id);
  const billing = await billingSummary(client);
  const jobs = Object.values(db.jobs)
    .filter((j) => j.clientId === client.id)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(({ id, title, status, languages, rush, createdAt, quote, billed }) => ({
      id, title, status, languages, rush, createdAt, quoteCents: quote?.totalCents, billedCents: billed?.totalCents,
    }));
  const memory = db.memory.filter((m) => m.clientId === client.id);
  res.json({
    client,
    billing,
    jobs,
    memory: { active: memory.filter((m) => m.active).length, total: memory.length },
    activity: db.activity.filter((a) => a.clientId === client.id).slice(0, 40),
  });
}));

app.post('/api/clients/:id/close-month', wrap(async (req, res) => {
  const client = getClient(req.params.id);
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

app.post('/api/clients/:id/jobs', upload.single('media'), wrap(async (req, res) => {
  const client = getClient(req.params.id);
  if (client.status !== 'active') throw new Error('Finish onboarding (save a card) before ordering');
  if (!req.file) throw new Error('Attach a video or audio file (max 18 MB)');
  const languages = [].concat(req.body.languages || []).flatMap((l) => l.split(',')).filter((l) => LANGUAGES[l]);
  if (!languages.length) throw new Error('Pick at least one language');
  const job = createJob(client, {
    title: req.body.title,
    filePath: req.file.path,
    mimeType: req.file.mimetype,
    languages,
    rush: req.body.rush === 'true' || req.body.rush === 'on',
  });
  logActivity(client.id, 'app', `New job "${job.title}" (${languages.map((l) => LANGUAGES[l].name).join(', ')}${job.rush ? ', rush' : ''})`);
  res.json({ id: job.id });
}));

app.get('/api/jobs/:id', wrap(async (req, res) => {
  const job = getJob(req.params.id);
  const client = db.clients[job.clientId];
  // Deep copy first: never strip fields from the stored job.
  const pub = JSON.parse(JSON.stringify(job));
  delete pub.videoFile;
  for (const L of Object.values(pub.langs || {})) {
    for (const l of L.lines) delete l.audioFile;
    delete L.mixFile;
  }
  res.json({ job: pub, client: { id: client.id, company: client.company } });
}));

app.post('/api/jobs/:id/approve-quote', wrap(async (req, res) => {
  const job = getJob(req.params.id);
  await approveQuote(db.clients[job.clientId], job);
  res.json({ ok: true });
}));

app.post('/api/jobs/:id/decide', wrap(async (req, res) => {
  const job = getJob(req.params.id);
  if (req.body.approvePassing) approvePassing(job);
  else decide(job, req.body.lang, Number(req.body.idx), req.body.decision);
  res.json({ ok: true });
}));

app.post('/api/jobs/:id/deliver', wrap(async (req, res) => {
  const job = getJob(req.params.id);
  await deliver(db.clients[job.clientId], job);
  res.json({ ok: true });
}));

app.post('/api/jobs/:id/dispute', wrap(async (req, res) => {
  const job = getJob(req.params.id);
  const credit = await dispute(db.clients[job.clientId], job, req.body.lang, Number(req.body.idx), req.body.reason);
  res.json({ ok: true, credit });
}));

// Final masters are released only once the invoice that billed them is paid.
app.get('/api/jobs/:id/download/:lang', (req, res) => {
  const job = db.jobs[req.params.id];
  if (!job) return res.status(404).send('Not found');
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
