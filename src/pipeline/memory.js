// Dub memory: deterministic matching only (hash + string similarity), so every
// discounted line can be explained and checked by the client. No AI here.
import crypto from 'node:crypto';
import { distance } from 'fastest-levenshtein';
import { db } from '../store.js';
import { PARTIAL_THRESHOLD } from '../config.js';

const FILLERS = new Set(['um', 'uh', 'erm', 'ah', 'hmm']);

export function normalize(text) {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^\p{L}\p{N}'\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w && !FILLERS.has(w))
    .join(' ');
}

export const hashText = (norm) => crypto.createHash('sha256').update(norm).digest('hex');

export function similarity(a, b) {
  const max = Math.max(a.length, b.length);
  return max === 0 ? 1 : 1 - distance(a, b) / max;
}

// Only human-approved, non-disputed lines are in memory.
function entriesFor(clientId, lang) {
  return db.memory.filter((m) => m.clientId === clientId && m.lang === lang && m.active);
}

// Returns { band, score, memoryId, matchedText, fromJobId }.
export function match(clientId, lang, norm, hash) {
  const entries = entriesFor(clientId, lang);
  const exact = entries.find((m) => m.hash === hash);
  if (exact) return { band: 'memory', score: 1, memoryId: exact.id, matchedText: exact.sourceText, fromJobId: exact.jobId };
  let best = null;
  for (const m of entries) {
    const s = similarity(norm, m.norm);
    if (!best || s > best.s) best = { s, m };
  }
  if (best && best.s >= PARTIAL_THRESHOLD) {
    return {
      band: 'partial',
      score: Math.round(best.s * 1000) / 1000,
      memoryId: best.m.id,
      matchedText: best.m.sourceText,
      fromJobId: best.m.jobId,
    };
  }
  return { band: 'new', score: best ? Math.round(best.s * 1000) / 1000 : 0, memoryId: null };
}
