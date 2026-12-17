import {
  base64ToArrayBuffer,
  floatToPcm16,
  pcm16Duration,
  pcm16ToFloat,
  resampleLinear,
  rmsLevel,
  VOICE_SAMPLE_RATE,
} from '../src/services/voice/pcm';
import {
  CLOSE_AUTH_FAILED,
  CLOSE_NO_VOICE_PLAN,
  CLOSE_NORMAL,
  CLOSE_SERVER_ERROR,
  CLOSE_VOICE_QUOTA,
  describeEndReason,
  endReasonFromClose,
  parseServerMessage,
  toolLabel,
} from '../src/services/voice/voiceProtocol';

describe('pcm', () => {
  it('converte float in PCM16 little-endian con saturazione', () => {
    const pcm = floatToPcm16(new Float32Array([0, 1, -1, 2, -2, 0.5, NaN]));
    const view = new DataView(pcm);
    expect(pcm.byteLength).toBe(14);
    expect(view.getInt16(0, true)).toBe(0);
    expect(view.getInt16(2, true)).toBe(32767);
    expect(view.getInt16(4, true)).toBe(-32768);
    expect(view.getInt16(6, true)).toBe(32767); // saturato
    expect(view.getInt16(8, true)).toBe(-32768); // saturato
    expect(view.getInt16(10, true)).toBe(16384);
    expect(view.getInt16(12, true)).toBe(0); // NaN -> silenzio
  });

  it('andata e ritorno float -> PCM16 -> float', () => {
    const input = new Float32Array([0, 0.25, -0.25, 0.999, -1]);
    const output = pcm16ToFloat(floatToPcm16(input));
    expect(output.length).toBe(input.length);
    input.forEach((value, i) => expect(output[i]).toBeCloseTo(value, 3));
  });

  it('ignora un byte dispari finale', () => {
    const buffer = new Uint8Array([0, 64, 7]).buffer; // 1 campione + 1 byte
    const out = pcm16ToFloat(buffer);
    expect(out.length).toBe(1);
    expect(out[0]).toBeCloseTo(0.5, 3);
  });

  it('ricampiona linearmente e lascia invariato a parità di frequenza', () => {
    const input = new Float32Array([0, 1, 0, -1]);
    expect(resampleLinear(input, 24000, 24000)).toBe(input);
    const up = resampleLinear(input, 24000, 48000);
    expect(up.length).toBe(8);
    expect(up[1]).toBeCloseTo(0.5, 5);
    const down = resampleLinear(new Float32Array(480), 48000, 24000);
    expect(down.length).toBe(240);
  });

  it('calcola il livello RMS e la durata', () => {
    expect(rmsLevel(new Float32Array(0))).toBe(0);
    expect(rmsLevel(new Float32Array([0.5, -0.5]))).toBeCloseTo(0.5, 5);
    expect(pcm16Duration(VOICE_SAMPLE_RATE * 2)).toBe(1);
  });

  it('decodifica base64 con e senza atob', () => {
    const bytes = [0, 1, 2, 250, 255, 128, 64];
    const b64 = Buffer.from(bytes).toString('base64');
    expect(Array.from(new Uint8Array(base64ToArrayBuffer(b64)))).toEqual(bytes);

    const originalAtob = globalThis.atob;
    // simula un runtime senza atob
    delete (globalThis as { atob?: typeof atob }).atob;
    try {
      expect(Array.from(new Uint8Array(base64ToArrayBuffer(b64)))).toEqual(bytes);
    } finally {
      globalThis.atob = originalAtob;
    }
  });
});

describe('voiceProtocol', () => {
  it('accetta solo messaggi JSON noti', () => {
    expect(parseServerMessage('{"type":"status","phase":"ready"}')).toEqual({ type: 'status', phase: 'ready' });
    expect(parseServerMessage('non json')).toBeNull();
    expect(parseServerMessage('[1,2]')).toBeNull();
    expect(parseServerMessage('{"type":"boh"}')).toBeNull();
    expect(parseServerMessage('{"phase":"ready"}')).toBeNull();
  });

  it('traduce i codici di chiusura', () => {
    expect(endReasonFromClose(CLOSE_AUTH_FAILED)).toBe('auth_failed');
    expect(endReasonFromClose(CLOSE_NO_VOICE_PLAN)).toBe('no_voice_plan');
    expect(endReasonFromClose(CLOSE_VOICE_QUOTA)).toBe('quota_exceeded');
    expect(endReasonFromClose(CLOSE_SERVER_ERROR)).toBe('server_error');
    expect(endReasonFromClose(CLOSE_NORMAL, 'idle_timeout')).toBe('idle_timeout');
    expect(endReasonFromClose(CLOSE_NORMAL, 'max_duration')).toBe('max_duration');
    expect(endReasonFromClose(CLOSE_NORMAL, null)).toBe('session_closed');
    expect(endReasonFromClose(1006)).toBe('connection_lost');
  });

  it('ha un messaggio per ogni motivo tranne la chiusura voluta', () => {
    expect(describeEndReason('client')).toBeNull();
    expect(describeEndReason('idle_timeout')).toMatch(/inattività/);
    expect(describeEndReason('quota_exceeded')).toMatch(/quota/);
  });

  it('dà nomi leggibili ai tool', () => {
    expect(toolLabel('add_task')).toBe('Creo il task');
    expect(toolLabel('tool_sconosciuto')).toBe('tool sconosciuto');
  });
});
