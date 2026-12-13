// Sarvam AI: English speech-to-text, English -> Indic translation,
// Indic text-to-speech, and QC via the Sarvam chat model.
import { SOURCE_LANG } from '../config.js';
import { concatWavs } from './wav.js';
import { extractWav16k, chunkWav, wordsToSegments } from './audio.js';

const BASE = 'https://api.sarvam.ai';

// body: a plain object (sent as JSON) or a function returning FormData (rebuilt per retry).
async function call(path, body, { retries = 3 } = {}) {
  const key = process.env.SARVAM_API_KEY;
  if (!key) throw new Error('SARVAM_API_KEY is not set');
  for (let attempt = 0; ; attempt++) {
    const isForm = typeof body === 'function';
    const res = await fetch(BASE + path, {
      method: 'POST',
      headers: isForm ? { 'api-subscription-key': key } : { 'api-subscription-key': key, 'content-type': 'application/json' },
      body: isForm ? body() : JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok) return json;
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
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

// ---------- Speech-to-text (Saaras) ----------

async function transcribeChunk(wav, keyterms) {
  const json = await call('/speech-to-text', () => {
    const fd = new FormData();
    fd.append('file', new Blob([wav], { type: 'audio/wav' }), 'chunk.wav');
    fd.append('model', process.env.SARVAM_STT_MODEL || 'saaras:v4');
    fd.append('mode', 'transcribe');
    fd.append('language_code', SOURCE_LANG);
    fd.append('timestamp_granularity', 'word');
    if (keyterms?.length) fd.append('keyterms', JSON.stringify(keyterms));
    return fd;
  });
  if (Array.isArray(json.words) && json.words.length) {
    let last = 0;
    return json.words
      .filter((w) => w.text && w.text.trim())
      .map((w) => {
        const start = w.start ?? last;
        const end = w.end ?? start;
        last = end;
        return { text: w.text.trim(), start, end };
      });
  }
  // No word timings: treat the whole chunk as one timed span.
  if (json.transcript?.trim()) return [{ text: json.transcript.trim(), start: 0, end: null }];
  return [];
}

// Returns dubbing segments [{ start, end, text }] for a video or audio file.
// keyterms: brand and person names Saaras should listen for (max 50).
export async function transcribeFile(filePath, keyterms = []) {
  const wav = await extractWav16k(filePath);
  const chunks = chunkWav(wav);
  const words = [];
  for (const c of chunks) {
    const chunkDur = (c.wav.length - 44) / 32000; // 16 kHz mono 16-bit
    for (const w of await transcribeChunk(c.wav, keyterms)) {
      words.push({ text: w.text, start: c.offset + w.start, end: c.offset + (w.end ?? chunkDur) });
    }
  }
  return wordsToSegments(words);
}

// ---------- QC (Sarvam chat model) ----------

export async function qcCheck(langName, items) {
  if (!items.length) return new Map();
  const schema = {
    type: 'object',
    properties: {
      results: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            back_translation: { type: 'string' },
            score: { type: 'integer' },
            issue: { type: 'string' },
          },
          required: ['id', 'back_translation', 'score', 'issue'],
          additionalProperties: false,
        },
      },
    },
    required: ['results'],
    additionalProperties: false,
  };
  const json = await call('/v1/chat/completions', {
    model: process.env.SARVAM_CHAT_MODEL || 'sarvam-105b',
    reasoning_effort: null,
    temperature: 0.2,
    max_tokens: 4096,
    response_format: { type: 'json_schema', json_schema: { name: 'dub_qc', schema, strict: true } },
    messages: [
      {
        role: 'system',
        content: 'You are a dubbing quality reviewer. Reply with JSON only.',
      },
      {
        role: 'user',
        content:
          `Each item has an English source line and its ${langName} dub script. ` +
          `Back-translate each ${langName} line into English, then score how faithfully it keeps the meaning of the source ` +
          '(5 = same meaning, 3 = noticeable drift, 1 = wrong). English words mixed into the script are normal and fine. ' +
          'Note any issue briefly (names, numbers, tone), else empty string. Return one result per item with the same id.\n\n' +
          JSON.stringify(items),
      },
    ],
  });
  let text = json.choices?.[0]?.message?.content || '';
  text = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  const start = text.indexOf('{');
  const out = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1));
  return new Map((out.results || []).map((r) => [r.id, { back: r.back_translation, score: r.score, issue: r.issue }]));
}
