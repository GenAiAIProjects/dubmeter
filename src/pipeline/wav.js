// Minimal PCM WAV helpers: read duration from the file itself (that is what we
// bill on) and stitch segment clips into one track aligned to the video.

export function parseWav(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a WAV file');
  }
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      // Streamed WAVs sometimes carry a bogus size; clamp to what we actually have.
      data = buf.subarray(body, Math.min(body + size, buf.length));
      break;
    }
    off = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('WAV missing fmt or data chunk');
  if (fmt.audioFormat !== 1) throw new Error(`Unsupported WAV format ${fmt.audioFormat} (need PCM)`);
  const bytesPerSec = fmt.sampleRate * fmt.channels * (fmt.bitsPerSample / 8);
  return { ...fmt, data, duration: data.length / bytesPerSec, bytesPerSec };
}

export function buildWav({ sampleRate, channels, bitsPerSample }, data) {
  const header = Buffer.alloc(44);
  const blockAlign = channels * (bitsPerSample / 8);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// Join several WAV buffers of the same format end to end.
export function concatWavs(buffers) {
  const parsed = buffers.map(parseWav);
  const fmt = parsed[0];
  return buildWav(fmt, Buffer.concat(parsed.map((p) => p.data)));
}

// clips: [{ start (seconds), wav (Buffer) }] in time order. Pads silence so each
// clip starts at its source timestamp (or right after the previous one if it overran).
export function assembleTrack(clips) {
  if (!clips.length) return null;
  const parsed = clips.map((c) => ({ start: c.start, ...parseWav(c.wav) }));
  const fmt = parsed[0];
  const blockAlign = fmt.channels * (fmt.bitsPerSample / 8);
  const parts = [];
  let written = 0;
  for (const p of parsed) {
    if (p.sampleRate !== fmt.sampleRate || p.channels !== fmt.channels || p.bitsPerSample !== fmt.bitsPerSample) {
      throw new Error('All clips must share one WAV format');
    }
    let target = Math.round(p.start * fmt.sampleRate) * blockAlign;
    if (target > written) {
      parts.push(Buffer.alloc(target - written));
      written = target;
    }
    parts.push(p.data);
    written += p.data.length;
  }
  return buildWav(fmt, Buffer.concat(parts));
}
