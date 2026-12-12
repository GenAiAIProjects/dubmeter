// Sarvam AI: English -> Indic translation and Indic text-to-speech.
import { SOURCE_LANG } from '../config.js';
import { concatWavs } from './wav.js';

const BASE = 'https://api.sarvam.ai';

async function call(path, body) {
  const key = process.env.SARVAM_API_KEY;
  if (!key) throw new Error('SARVAM_API_KEY is not set');
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(BASE + path, {
      method: 'POST',
      headers: { 'api-subscription-key': key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok) return json;
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await new Promise((r) => setTimeout(r, 800 * 2 ** attempt));
      continue;
    }
    throw new Error(`Sarvam ${path} ${res.status}: ${json?.error?.message || JSON.stringify(json)}`);
  }
}

export async function translate(text, targetLang) {
  const json = await call('/translate', {
    input: text,
    source_language_code: SOURCE_LANG,
    target_language_code: targetLang,
    model: process.env.SARVAM_TRANSLATE_MODEL || 'mayura:v1',
    mode: process.env.SARVAM_TRANSLATE_MODE || 'modern-colloquial',
  });
  return json.translated_text;
}

// Returns a single PCM WAV buffer (22.05 kHz) for the text.
export async function speak(text, lang) {
  const json = await call('/text-to-speech', {
    text,
    language_code: lang,
    model: process.env.SARVAM_TTS_MODEL || 'bulbul:v3',
    speaker: process.env.SARVAM_TTS_SPEAKER || 'shubh',
    pace: 1.05,
    speech_sample_rate: 22050,
    output_audio_codec: 'wav',
  });
  const buffers = (json.audios || []).map((b64) => Buffer.from(b64, 'base64'));
  if (!buffers.length) throw new Error('Sarvam TTS returned no audio');
  return buffers.length === 1 ? buffers[0] : concatWavs(buffers);
}
