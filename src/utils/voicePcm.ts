export const PCM_SAMPLE_RATE = 24_000;
export const PCM_BYTES_PER_SECOND = PCM_SAMPLE_RATE * 2;
const MAX_REPLY_BYTES = PCM_BYTES_PER_SECOND * 90;
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function encodePcm(samples: ArrayLike<number>): ArrayBuffer {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i], true);
  return buffer;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  let part = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1] ?? 0, c = bytes[i + 2] ?? 0;
    part += BASE64[a >> 2] + BASE64[((a & 3) << 4) | (b >> 4)]
      + (i + 1 < bytes.length ? BASE64[((b & 15) << 2) | (c >> 6)] : '=')
      + (i + 2 < bytes.length ? BASE64[c & 63] : '=');
    if (part.length >= 8192) {
      parts.push(part);
      part = '';
    }
  }
  parts.push(part);
  return parts.join('');
}

function decodePcm(data: string): Uint8Array {
  if (!data.length || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new Error('Invalid base64 voice chunk');
  }
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const bytes = new Uint8Array(data.length * 3 / 4 - padding);
  for (let i = 0, j = 0; i < data.length; i += 4) {
    const a = BASE64.indexOf(data[i]), b = BASE64.indexOf(data[i + 1]);
    const c = BASE64.indexOf(data[i + 2]) & 63, d = BASE64.indexOf(data[i + 3]) & 63;
    bytes[j++] = (a << 2) | (b >> 4);
    if (j < bytes.length) bytes[j++] = (b << 4) | (c >> 2);
    if (j < bytes.length) bytes[j++] = (c << 6) | d;
  }
  if (bytes.length % 2 !== 0) throw new Error('Incomplete PCM16 sample');
  return bytes;
}

/** A single, ordered WAV per reply: no gaps, queue races, or lost final chunks. */
export class VoiceReply {
  private chunks: Uint8Array[] = [];
  private size = 0;

  get pending(): boolean { return this.size > 0; }

  append(data: string, index: number): void {
    if (index < this.chunks.length) return; // Ignore a repeated frame.
    if (index !== this.chunks.length) throw new Error('Missing audio frame');
    const pcm = decodePcm(data);
    if (this.size + pcm.length > MAX_REPLY_BYTES) throw new Error('Voice reply too long');
    this.chunks.push(pcm);
    this.size += pcm.length;
  }

  clear(): void {
    this.chunks = [];
    this.size = 0;
  }

  finish(): Uint8Array | null {
    if (!this.size) return null;
    const wav = new Uint8Array(44 + this.size);
    const view = new DataView(wav.buffer);
    wav.set([82, 73, 70, 70], 0); // RIFF
    view.setUint32(4, wav.length - 8, true);
    wav.set([87, 65, 86, 69, 102, 109, 116, 32], 8); // WAVEfmt
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, PCM_SAMPLE_RATE, true);
    view.setUint32(28, PCM_BYTES_PER_SECOND, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    wav.set([100, 97, 116, 97], 36); // data
    view.setUint32(40, this.size, true);
    let offset = 44;
    for (const pcm of this.chunks) {
      wav.set(pcm, offset);
      offset += pcm.length;
    }
    this.clear();
    return wav;
  }
}
