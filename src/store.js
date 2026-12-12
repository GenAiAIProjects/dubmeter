// Tiny JSON-file store. Good enough for a hackathon demo; point DATA_DIR at a
// persistent volume in production so data survives restarts.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
export const MEDIA_DIR = path.join(DATA_DIR, 'media');
export const UPLOAD_DIR = path.join(MEDIA_DIR, 'uploads');
export const AUDIO_DIR = path.join(MEDIA_DIR, 'audio');
export const MIX_DIR = path.join(MEDIA_DIR, 'mix');
for (const d of [DATA_DIR, MEDIA_DIR, UPLOAD_DIR, AUDIO_DIR, MIX_DIR]) fs.mkdirSync(d, { recursive: true });

const DB_FILE = path.join(DATA_DIR, 'db.json');

function load() {
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    return {};
  }
}

export const db = Object.assign(
  { clients: {}, jobs: {}, memory: [], activity: [], processedEvents: [] },
  load(),
);

let timer = null;
export function save() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
    fs.renameSync(tmp, DB_FILE);
  }, 50);
}

export const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;

export function logActivity(clientId, source, message, extra = {}) {
  db.activity.unshift({ id: newId('act'), clientId, source, message, at: Date.now(), ...extra });
  db.activity = db.activity.slice(0, 500);
  save();
}

export function clientByCustomer(customerId) {
  return Object.values(db.clients).find((c) => c.stripeCustomerId === customerId);
}
