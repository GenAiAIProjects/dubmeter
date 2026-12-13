// Job lifecycle: transcribing -> quoted -> dubbing -> review -> delivered -> paid
import fs from 'node:fs';
import path from 'node:path';
import { db, save, newId, logActivity, UPLOAD_DIR, AUDIO_DIR, MIX_DIR } from './store.js';
import { LANGUAGES, BANDS } from './config.js';
import * as gemini from './pipeline/gemini.js';
import { translate, speak, transcribeFile as sarvamTranscribe, qcCheck as sarvamQc } from './pipeline/sarvam.js';
import { normalize, hashText, match } from './pipeline/memory.js';
import { parseWav, assembleTrack } from './pipeline/wav.js';
import { rateTable, ensureLanguages, reportUsage, creditSegment } from './billing.js';

const mediaUrl = (abs) => '/media/' + path.relative(path.join(UPLOAD_DIR, '..'), abs).split(path.sep).join('/');

async function pool(items, size, fn) {
  const queue = items.map((item, i) => [item, i]);
  const workers = Array.from({ length: Math.min(size, queue.length) }, async () => {
    while (queue.length) {
      const [item, i] = queue.shift();
      await fn(item, i);
    }
  });
  await Promise.all(workers);
}

// Sarvam first, Gemini as backup. Logs which provider did the work.
async function firstOk(job, label, attempts) {
  let lastErr;
  for (const [name, fn] of attempts) {
    try {
      const result = await fn();
      return { result, provider: name };
    } catch (e) {
      lastErr = e;
      console.warn(`[job ${job.id}] ${label} via ${name} failed:`, e.message);
      step(job, `${label}: ${name} unavailable (${e.message.slice(0, 120)}). Trying backup...`);
    }
  }
  throw lastErr;
}

function step(job, message) {
  job.log.push({ at: Date.now(), message });
  save();
}

function fail(job, err) {
  job.status = 'failed';
  job.error = err.message;
  step(job, `Failed: ${err.message}`);
  console.error(`[job ${job.id}]`, err);
}

// ---------- 1. Upload + transcribe + match + quote ----------

export function createJob(client, { title, filePath, mimeType, languages, rush, terms = [] }) {
  const job = {
    id: newId('job'),
    clientId: client.id,
    title: title || 'Untitled episode',
    videoFile: filePath,
    videoUrl: mediaUrl(filePath),
    mimeType,
    languages,
    rush: !!rush,
    terms,
    status: 'transcribing',
    createdAt: Date.now(),
    segments: [],
    langs: {},
    log: [],
  };
  db.jobs[job.id] = job;
  step(job, 'Uploaded. Transcribing with Sarvam (Gemini as backup)...');
  analyze(job).catch((e) => fail(job, e));
  return job;
}

async function analyze(job) {
  const { result: segs, provider } = await firstOk(job, 'Transcription', [
    ['Sarvam Saaras', () => sarvamTranscribe(job.videoFile, job.terms)],
    ['Gemini', () => gemini.transcribe(fs.readFileSync(job.videoFile), job.mimeType, job.terms)],
  ]);
  if (!segs.length) throw new Error('No speech found in the file');
  job.transcribedBy = provider;
  job.segments = segs.map((s, idx) => {
    const norm = normalize(s.text);
    return { idx, ...s, norm, hash: hashText(norm) };
  });
  step(job, `Transcribed ${segs.length} segments with ${provider}. Matching against dub memory...`);
  await requote(job);
  job.status = 'quoted';
  step(job, 'Quote ready. Waiting for client approval.');
}

// Match every segment per language and price it with the live Stripe prices.
async function requote(job) {
  const { perSecondCents, rushCents } = await rateTable();
  job.quote = { byLang: {}, totalCents: 0, rushCents: 0, seconds: 0 };
  for (const lang of job.languages) {
    const lines = job.segments.map((s) => {
      const m = match(job.clientId, lang, s.norm, s.hash);
      return {
        idx: s.idx,
        band: m.band,
        score: m.score,
        memoryId: m.memoryId,
        matchedText: m.matchedText || null,
        fromJobId: m.fromJobId || null,
        quotedSeconds: Math.max(1, Math.ceil(s.end - s.start)),
        decision: 'pending',
      };
    });
    const bands = {};
    for (const band of Object.keys(BANDS)) {
      const seconds = lines.filter((l) => l.band === band).reduce((a, l) => a + l.quotedSeconds, 0);
      bands[band] = { seconds, rateCents: perSecondCents[lang][band], cents: Math.round(seconds * perSecondCents[lang][band]) };
    }
    const cents = Object.values(bands).reduce((a, b) => a + b.cents, 0);
    const seconds = Object.values(bands).reduce((a, b) => a + b.seconds, 0);
    job.langs[lang] = { lines, mixUrl: null };
    job.quote.byLang[lang] = { bands, cents, seconds };
    job.quote.totalCents += cents;
    job.quote.seconds += seconds;
  }
  if (job.rush) {
    job.quote.rushCents = Math.round(job.quote.seconds * rushCents);
    job.quote.totalCents += job.quote.rushCents;
  }
  job.quote.rushRateCents = rushCents;
  save();
}

// ---------- 2. Client approves the quote -> dub ----------

export async function approveQuote(client, job) {
  if (job.status !== 'quoted') throw new Error(`Job is ${job.status}, not awaiting a quote`);
  await ensureLanguages(client, job.languages);
  // Memory may have grown since the quote (another job delivered): re-match so the client gets the best band.
  await requote(job);
  job.status = 'dubbing';
  job.quoteApprovedAt = Date.now();
  step(job, `Quote approved ($${(job.quote.totalCents / 100).toFixed(2)} max). Dubbing...`);
  logActivity(client.id, 'app', `Quote approved for "${job.title}": up to $${(job.quote.totalCents / 100).toFixed(2)}`);
  dub(job).catch((e) => fail(job, e));
}

async function dub(job) {
  for (const lang of job.languages) {
    const { name } = LANGUAGES[lang];
    const L = job.langs[lang];
    let reused = 0;
    await pool(L.lines, 3, async (line) => {
      const seg = job.segments[line.idx];
      if (line.band === 'memory') {
        const mem = db.memory.find((m) => m.id === line.memoryId);
        line.translation = mem.translation;
        line.audioFile = mem.audioFile;
        line.reused = true;
        reused++;
      } else {
        line.translation = await translate(seg.text, lang);
        const wav = await speak(line.translation, lang);
        line.audioFile = path.join(AUDIO_DIR, `${job.id}_${LANGUAGES[lang].short}_${line.idx}.wav`);
        fs.writeFileSync(line.audioFile, wav);
      }
      line.audioUrl = mediaUrl(line.audioFile);
      line.deliveredSeconds = Math.round(parseWav(fs.readFileSync(line.audioFile)).duration * 100) / 100;
    });
    step(job, `${name}: ${L.lines.length - reused} lines voiced by Sarvam, ${reused} reused from memory. Running QC...`);

    const toCheck = L.lines.filter((l) => !l.reused).map((l) => ({
      id: l.idx, source: job.segments[l.idx].text, translation: l.translation,
    }));
    let qc = new Map();
    try {
      const out = await firstOk(job, `${name} QC`, [
        ['Sarvam chat', () => sarvamQc(name, toCheck)],
        ['Gemini', () => gemini.qcCheck(name, toCheck)],
      ]);
      qc = out.result;
      if (toCheck.length) step(job, `${name}: QC by ${out.provider}.`);
    } catch (e) {
      step(job, `${name}: QC check unavailable (${e.message.slice(0, 120)}). Review manually.`);
    }
    for (const l of L.lines) {
      if (l.reused) {
        l.qc = { score: 5, back: null, issue: 'Previously approved by a reviewer' };
        l.decision = 'approved';
      } else {
        l.qc = qc.get(l.idx) || null;
      }
    }
    buildMix(job, lang, false);
  }
  job.status = 'review';
  step(job, 'Ready for studio review.');
}

function buildMix(job, lang, approvedOnly) {
  const L = job.langs[lang];
  const clips = L.lines
    .filter((l) => l.audioFile && (!approvedOnly || l.decision === 'approved'))
    .map((l) => ({ start: job.segments[l.idx].start, wav: fs.readFileSync(l.audioFile) }));
  const track = assembleTrack(clips);
  if (!track) return;
  const file = path.join(MIX_DIR, `${job.id}_${LANGUAGES[lang].short}${approvedOnly ? '_final' : ''}.wav`);
  fs.writeFileSync(file, track);
  L.mixFile = file;
  L.mixUrl = mediaUrl(file) + `?v=${Date.now()}`;
}

// ---------- 3. Studio review ----------

export function decide(job, lang, idx, decision) {
  if (job.status !== 'review') throw new Error('Job is not in review');
  const line = job.langs[lang]?.lines.find((l) => l.idx === idx);
  if (!line) throw new Error('No such line');
  if (!['approved', 'rejected', 'pending'].includes(decision)) throw new Error('Bad decision');
  line.decision = decision;
  save();
}

export function approvePassing(job, minScore = 4) {
  for (const lang of job.languages) {
    for (const l of job.langs[lang].lines) {
      if (l.decision === 'pending' && (l.qc?.score ?? 0) >= minScore) l.decision = 'approved';
    }
  }
  save();
}

// ---------- 4. Deliver: bill only approved lines, capped at the quote ----------

export async function deliver(client, job) {
  if (job.status !== 'review') throw new Error('Job is not in review');
  const pending = job.languages.flatMap((lang) => job.langs[lang].lines.filter((l) => l.decision === 'pending'));
  if (pending.length) throw new Error(`${pending.length} line(s) still need a decision`);

  const { perSecondCents, rushCents } = await rateTable();
  const usage = [];
  let rushSeconds = 0;
  job.billed = { byLang: {}, totalCents: 0 };

  for (const lang of job.languages) {
    const L = job.langs[lang];
    const bands = {};
    for (const band of Object.keys(BANDS)) bands[band] = { seconds: 0, rateCents: perSecondCents[lang][band], cents: 0, lines: 0 };
    for (const l of L.lines) {
      if (l.decision !== 'approved') continue;
      // The rule: bill the delivered audio length, never more than the quoted source length.
      l.billedSeconds = Math.min(Math.ceil(l.deliveredSeconds), l.quotedSeconds);
      l.billedRateCents = perSecondCents[lang][l.band];
      bands[l.band].seconds += l.billedSeconds;
      bands[l.band].lines++;
    }
    let cents = 0;
    for (const [band, b] of Object.entries(bands)) {
      b.cents = Math.round(b.seconds * b.rateCents);
      cents += b.cents;
      rushSeconds += b.seconds;
      usage.push({ lang, band, seconds: b.seconds, identifier: `${job.id}:${lang}:${band}` });
    }
    job.billed.byLang[lang] = { bands, cents };
    job.billed.totalCents += cents;

    // Approved new/partial lines become dub memory for future episodes.
    for (const l of L.lines) {
      if (l.decision !== 'approved' || l.reused) continue;
      const seg = job.segments[l.idx];
      db.memory.push({
        id: newId('mem'), clientId: client.id, lang, hash: seg.hash, norm: seg.norm,
        sourceText: seg.text, translation: l.translation, audioFile: l.audioFile,
        jobId: job.id, jobTitle: job.title, idx: l.idx, active: true, approvedAt: Date.now(),
      });
    }
    buildMix(job, lang, true);
  }
  if (job.rush && rushSeconds) {
    usage.push({ lang: null, band: 'rush', seconds: rushSeconds, identifier: `${job.id}:rush` });
    job.billed.rushCents = Math.round(rushSeconds * rushCents);
    job.billed.totalCents += job.billed.rushCents;
  }

  job.deliveredClock = await reportUsage(client, usage);
  job.billed.meterEvents = usage.filter((u) => u.seconds).map((u) => ({ event: u.eventName, seconds: u.seconds, identifier: u.identifier }));
  job.status = 'delivered';
  job.deliveredAt = Date.now();
  step(job, `Delivered. ${job.billed.meterEvents.length} meter events sent to Stripe ($${(job.billed.totalCents / 100).toFixed(2)}).`);
  logActivity(client.id, 'app', `Delivered "${job.title}": ${job.billed.meterEvents.length} meter events, $${(job.billed.totalCents / 100).toFixed(2)} of usage`);
  save();
}

// ---------- 5. Post-billing QC failure -> automatic credit ----------

export async function dispute(client, job, lang, idx, reason) {
  if (job.status !== 'paid') throw new Error('Only lines on a paid invoice can be credited');
  const line = job.langs[lang]?.lines.find((l) => l.idx === idx);
  if (!line || line.decision !== 'approved') throw new Error('Line was not billed');
  if (line.credit) throw new Error('Line already credited');
  const credit = await creditSegment(client, job, lang, line);
  line.credit = { ...credit, reason, at: Date.now() };
  // A rejected line must never be reused at the memory rate again.
  for (const m of db.memory) {
    if ((m.jobId === job.id && m.idx === idx && m.lang === lang) || m.id === line.memoryId) m.active = false;
  }
  logActivity(
    client.id, 'app',
    `${credit.type === 'credit_note' ? `Credit note ${credit.number}` : 'Balance credit'} issued: $${(credit.cents / 100).toFixed(2)} ` +
    `for ${LANGUAGES[lang].name} line ${idx + 1} of "${job.title}" (${reason || 'QC failure'}). Line removed from dub memory.`,
  );
  save();
  return line.credit;
}
