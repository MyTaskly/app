/**
 * Conversioni audio per la chat vocale: il server (e la Realtime API di OpenAI)
 * lavorano in PCM16 little-endian mono a 24 kHz, la libreria audio in Float32.
 */

export const VOICE_SAMPLE_RATE = 24000;

/** Float32 [-1, 1] -> PCM16 little-endian. */
export function floatToPcm16(samples: Float32Array): ArrayBuffer {
  const out = new ArrayBuffer(samples.length * 2);
  const view = new DataView(out);
  for (let i = 0; i < samples.length; i++) {
    let s = samples[i];
    if (!(s === s)) s = 0; // NaN
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    view.setInt16(i * 2, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
  }
  return out;
}

/** PCM16 little-endian -> Float32 [-1, 1]. Un eventuale byte dispari finale viene ignorato. */
export function pcm16ToFloat(data: ArrayBuffer): Float32Array<ArrayBuffer> {
  const count = Math.floor(data.byteLength / 2);
  const view = new DataView(data, 0, count * 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true) / 0x8000;
  }
  return out;
}

/**
 * Ricampionamento lineare. Serve solo se il dispositivo non consegna il
 * microfono alla frequenza richiesta (24 kHz): per la voce è sufficiente.
 */
export function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || input.length === 0 || fromRate <= 0 || toRate <= 0) {
    return input;
  }
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLength);
  const last = input.length - 1;
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[Math.min(idx, last)];
    const b = input[Math.min(idx + 1, last)];
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/** Livello RMS (0..1) per animare l'interfaccia. */
export function rmsLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] * samples[i];
  }
  return Math.min(1, Math.sqrt(sum / samples.length));
}

/** Durata in secondi di un buffer PCM16 mono a 24 kHz. */
export function pcm16Duration(byteLength: number, sampleRate: number = VOICE_SAMPLE_RATE): number {
  return byteLength / 2 / sampleRate;
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 -> ArrayBuffer (audio del protocollo 1, inviato come JSON). */
export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  if (typeof globalThis.atob === 'function') {
    const binary = globalThis.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
  }
  const clean = base64.replace(/[^A-Za-z0-9+/]/g, '');
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (let i = 0; i < clean.length; i++) {
    buffer = (buffer << 6) | BASE64_ALPHABET.indexOf(clean[i]);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[index++] = (buffer >> bits) & 0xff;
    }
  }
  return bytes.buffer.slice(0, index);
}
