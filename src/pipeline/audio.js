// Audio prep for speech-to-text: extract 16 kHz mono PCM from any upload
// (video or audio) and cut it into short pieces at quiet moments.
import { execFile } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { parseWav, buildWav } from './wav.js';

export function extractWav16k(filePath) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) return reject(new Error('ffmpeg binary not available'));
    execFile(
      ffmpegPath,
      ['-v', 'error', '-i', filePath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 512 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`ffmpeg failed: ${stderr?.toString().slice(0, 300) || err.message}`));
        resolve(stdout);
      },
    );
  });
}

// Split into pieces no longer than maxSec, cutting at the lowest-energy
// 20 ms frame between minSec and maxSec so words aren't cut in half.
export function chunkWav(wavBuf, { minSec = 18, maxSec = 26 } = {}) {
  const w = parseWav(wavBuf);
  const bytesPerSample = (w.bitsPerSample / 8) * w.channels;
  const totalSamples = Math.floor(w.data.length / bytesPerSample);
  const frame = Math.round(w.sampleRate * 0.02);
  const sampleAt = (i) => w.data.readInt16LE(i * bytesPerSample);
  const energy = (from) => {
    let sum = 0;
    for (let i = from; i < Math.min(from + frame, totalSamples); i++) sum += Math.abs(sampleAt(i));
    return sum;
  };

  const chunks = [];
  let start = 0;
  while (start < totalSamples) {
    let end = totalSamples;
    if (totalSamples - start > maxSec * w.sampleRate) {
      let best = start + maxSec * w.sampleRate;
      let bestE = Infinity;
      for (let i = start + minSec * w.sampleRate; i < start + maxSec * w.sampleRate; i += frame) {
        const e = energy(i);
        if (e < bestE) { bestE = e; best = i; }
      }
      end = best;
    }
    chunks.push({
      offset: start / w.sampleRate,
      wav: buildWav(w, w.data.subarray(start * bytesPerSample, end * bytesPerSample)),
    });
    start = end;
  }
  return chunks;
}

// Turn timed words into dubbing segments: split at sentence ends, long pauses,
// or when a segment gets too long.
export function wordsToSegments(words, { maxSec = 12, maxChars = 220, pause = 0.7 } = {}) {
  const segs = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.text.trim()) segs.push({ start: cur.start, end: cur.end, text: cur.text.trim() });
    cur = null;
  };
  for (let i = 0; i < words.length; i++) {
    const wd = words[i];
    if (cur && wd.start - cur.end > pause) flush();
    if (!cur) cur = { start: wd.start, end: wd.end, text: '' };
    cur.text += (cur.text ? ' ' : '') + wd.text;
    cur.end = wd.end;
    const sentenceEnd = /[.?!।]["')\]]*$/.test(wd.text);
    if (sentenceEnd || cur.end - cur.start >= maxSec || cur.text.length >= maxChars) flush();
  }
  flush();
  return segs;
}
