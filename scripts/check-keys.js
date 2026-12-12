// Smoke-tests each API key with one tiny call. Never prints the keys.
import 'dotenv/config';
import fs from 'node:fs';
import Stripe from 'stripe';
import { translate, speak } from '../src/pipeline/sarvam.js';
import { parseWav } from '../src/pipeline/wav.js';

async function check(name, fn) {
  try {
    console.log(`OK   ${name}: ${await fn()}`);
  } catch (e) {
    console.log(`FAIL ${name}: ${e.message}`);
  }
}

await check('Stripe', async () => {
  const s = new Stripe(process.env.STRIPE_SECRET_KEY);
  const acct = await s.accounts.retrieve();
  return `${acct.settings?.dashboard?.display_name || acct.id} (${process.env.STRIPE_SECRET_KEY.startsWith('sk_test_') ? 'test/sandbox' : 'LIVE - use a sandbox key!'})`;
});

await check('Sarvam translate', () => translate('Welcome back to the course.', 'hi-IN'));

await check('Sarvam TTS', async () => {
  const wav = await speak('नमस्ते, कोर्स में आपका स्वागत है।', 'hi-IN');
  fs.mkdirSync('data', { recursive: true });
  fs.writeFileSync('data/tts-check.wav', wav);
  const w = parseWav(wav);
  return `${w.duration.toFixed(2)}s, ${w.sampleRate} Hz, ${w.bitsPerSample}-bit (saved data/tts-check.wav)`;
});

await check(`Gemini (${process.env.GEMINI_MODEL || 'gemini-3.6-flash'})`, async () => {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY is not set');
  const model = process.env.GEMINI_MODEL || 'gemini-3.6-flash';
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: 'Reply with the single word: ready' }] }] }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${res.status} ${json.error?.message}`);
  return json.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
});
