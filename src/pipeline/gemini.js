// Gemini (REST generateContent): backup for transcription and QC when Sarvam
// is unavailable. Gemini never sets a price: it only produces text and flags.

const models = () => [
  process.env.GEMINI_MODEL || 'gemini-3.6-flash',
  process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.5-flash-lite',
].filter((m, i, a) => m && a.indexOf(m) === i);

// Tries each model in turn; an overloaded model (429/503) falls through to the next.
async function generateJSON(parts, schema) {
  let lastErr;
  for (const m of models()) {
    try {
      return await generateWith(m, parts, schema);
    } catch (e) {
      lastErr = e;
      if (!e.retryable) throw e;
      console.warn(`[gemini] ${m} unavailable, trying next model: ${e.message}`);
    }
  }
  throw lastErr;
}

async function generateWith(model, parts, schema) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY is not set');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.2 },
      }),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok) {
      const text = (json.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
      if (!text) throw new Error(`Gemini returned no text (${json.candidates?.[0]?.finishReason || 'unknown'})`);
      return JSON.parse(text);
    }
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < 2) {
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    throw Object.assign(new Error(`Gemini ${model} ${res.status}: ${json?.error?.message || JSON.stringify(json)}`), { retryable });
  }
}

const TRANSCRIPT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    segments: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          start: { type: 'NUMBER', description: 'Start time in seconds from the beginning of the file' },
          end: { type: 'NUMBER', description: 'End time in seconds' },
          text: { type: 'STRING', description: 'Verbatim English speech' },
        },
        required: ['start', 'end', 'text'],
      },
    },
  },
  required: ['segments'],
};

export async function transcribe(buffer, mimeType, keyterms = []) {
  const out = await generateJSON(
    [
      { inline_data: { mime_type: mimeType, data: buffer.toString('base64') } },
      {
        text:
          'Transcribe the English speech in this media for a dubbing studio. ' +
          'Split it into segments that are each one complete sentence or clause, 2-12 seconds long and at most 220 characters. ' +
          'Give start and end in seconds (decimals allowed) measured from the start of the file. ' +
          'Write the exact words spoken, with no speaker labels and nothing for music or silence. ' +
          'If the same sentence is spoken again later, transcribe it the same way each time.' +
          (keyterms.length ? ` These names and terms appear in the audio; spell them exactly like this: ${keyterms.join(', ')}.` : ''),
      },
    ],
    TRANSCRIPT_SCHEMA,
  );
  return (out.segments || [])
    .filter((s) => s.text && s.text.trim() && s.end > s.start)
    .sort((a, b) => a.start - b.start)
    .map((s) => ({ start: Number(s.start), end: Number(s.end), text: s.text.trim() }));
}

const QC_SCHEMA = {
  type: 'OBJECT',
  properties: {
    results: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          id: { type: 'INTEGER' },
          back_translation: { type: 'STRING' },
          score: { type: 'INTEGER', description: '1-5, 5 = same meaning as the source' },
          issue: { type: 'STRING', description: 'Short note on any problem, or empty string' },
        },
        required: ['id', 'back_translation', 'score', 'issue'],
      },
    },
  },
  required: ['results'],
};

// items: [{ id, source, translation }]. Returns Map(id -> { back, score, issue }).
export async function qcCheck(langName, items) {
  if (!items.length) return new Map();
  const out = await generateJSON(
    [
      {
        text:
          `You are a dubbing quality reviewer. Each item has an English source line and its ${langName} dub script. ` +
          `Back-translate each ${langName} line into English, then score how faithfully it keeps the meaning of the source ` +
          '(5 = same meaning, 3 = noticeable drift, 1 = wrong). Note any issue briefly (names, numbers, tone), else empty string. ' +
          'Return one result per item with the same id.\n\n' +
          JSON.stringify(items),
      },
    ],
    QC_SCHEMA,
  );
  return new Map((out.results || []).map((r) => [r.id, { back: r.back_translation, score: r.score, issue: r.issue }]));
}
