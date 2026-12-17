import type { VoiceAudioEngine } from '../src/services/voice/audioEngine';
import { VoiceSession, type VoiceSessionState, type WebSocketLike } from '../src/services/voice/VoiceSession';
import type { VoiceEndReason } from '../src/services/voice/voiceProtocol';

/** Finto WebSocket: registra ciò che il client invia e permette di simulare il server. */
class FakeSocket implements WebSocketLike {
  binaryType = 'blob';
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code: number; reason?: string }) => void) | null = null;
  sent: (string | ArrayBuffer)[] = [];
  closedWith: { code?: number; reason?: string } | null = null;

  constructor(public url: string) {}

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.readyState = 3;
  }

  // ── lato server ──
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  json(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  status(phase: string, extra: Record<string, unknown> = {}): void {
    this.json({ type: 'status', phase, ...extra });
  }

  binary(bytes: number): void {
    this.onmessage?.({ data: new ArrayBuffer(bytes) });
  }

  serverClose(code: number, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  jsonSent(): Record<string, unknown>[] {
    return this.sent.filter((m): m is string => typeof m === 'string').map(m => JSON.parse(m));
  }

  binarySent(): ArrayBuffer[] {
    return this.sent.filter((m): m is ArrayBuffer => m instanceof ArrayBuffer);
  }
}

/** Finto motore audio: la riproduzione dura quanto deciso dal test. */
class FakeAudio implements VoiceAudioEngine {
  onMic: ((pcm: ArrayBuffer, level: number) => void) | null = null;
  started = false;
  stopped = 0;
  enqueued: ArrayBuffer[] = [];
  flushes = 0;
  pending = 0;
  failStart = false;

  async start(onMicFrame: (pcm: ArrayBuffer, level: number) => void): Promise<void> {
    if (this.failStart) throw new Error('microfono occupato');
    this.onMic = onMicFrame;
    this.started = true;
  }

  async stop(): Promise<void> {
    this.stopped += 1;
    this.started = false;
  }

  enqueuePlayback(pcm16: ArrayBuffer): void {
    this.enqueued.push(pcm16);
    this.pending += pcm16.byteLength / 48000;
  }

  flushPlayback(): void {
    this.flushes += 1;
    this.pending = 0;
  }

  pendingPlaybackSeconds(): number {
    return this.pending;
  }

  mic(level = 0.3): void {
    this.onMic?.(new ArrayBuffer(4800), level);
  }
}

const flush = () => new Promise<void>(resolve => jest.requireActual<typeof import('timers')>('timers').setImmediate(resolve));

function setup(options: { fullDuplex?: boolean; token?: string | null } = {}) {
  let clock = 1_000_000;
  const audio = new FakeAudio();
  const sockets: FakeSocket[] = [];
  const states: VoiceSessionState[] = [];
  const ended: VoiceEndReason[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const events = {
    onStateChange: jest.fn((s: VoiceSessionState) => states.push(s)),
    onReady: jest.fn(),
    onTranscript: jest.fn(),
    onAssistantDelta: jest.fn(),
    onToolStart: jest.fn(),
    onToolEnd: jest.fn(),
    onWarning: jest.fn((m: string) => warnings.push(m)),
    onError: jest.fn((m: string) => errors.push(m)),
    onEnded: jest.fn((r: VoiceEndReason) => ended.push(r)),
    onMicLevel: jest.fn(),
    onFirstAudio: jest.fn(),
  };
  const session = new VoiceSession({
    url: 'wss://example.test/chat/voice-bot-websocket',
    getToken: async () => (options.token === undefined ? 'tok' : options.token),
    audio,
    events,
    fullDuplex: options.fullDuplex,
    echoTailMs: 600,
    playbackPollMs: 100,
    pingIntervalMs: 25000,
    authTimeoutMs: 20000,
    createWebSocket: url => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    now: () => clock,
  });
  return {
    session,
    audio,
    events,
    states,
    ended,
    errors,
    warnings,
    socket: () => sockets[0],
    advance: (ms: number) => {
      clock += ms;
      jest.advanceTimersByTime(ms);
    },
  };
}

/** Porta la sessione fino a "listening" con protocollo 2. */
async function connected(options: { fullDuplex?: boolean; protocol?: number | null } = {}) {
  const ctx = setup(options);
  await ctx.session.start();
  const ws = ctx.socket();
  ws.open();
  ws.status('authenticated', options.protocol === null ? {} : { protocol: options.protocol ?? 2 });
  await flush(); // avvio del motore audio
  ws.status('ready', { protocol: options.protocol ?? 2, tools_available: true, max_session_seconds: 900 });
  return { ...ctx, ws };
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['setImmediate'] });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('VoiceSession', () => {
  it('si autentica con il protocollo 2 e arriva in ascolto', async () => {
    const { session, ws, states, events, audio } = await connected();
    expect(ws.binaryType).toBe('arraybuffer');
    expect(ws.jsonSent()[0]).toEqual({ type: 'auth', token: 'Bearer tok', protocol: 2 });
    expect(audio.started).toBe(true);
    expect(states).toEqual(['connecting', 'authenticating', 'setting_up', 'listening']);
    expect(events.onReady).toHaveBeenCalledWith({ protocol: 2, toolsAvailable: true, maxSessionSeconds: 900 });
    expect(session.getProtocol()).toBe(2);
  });

  it('senza token termina con auth_failed senza aprire il socket', async () => {
    const ctx = setup({ token: null });
    await ctx.session.start();
    expect(ctx.socket()).toBeUndefined();
    expect(ctx.ended).toEqual(['auth_failed']);
    expect(ctx.errors).toHaveLength(1);
  });

  it('invia il microfono in binario solo dopo ready e non quando è muto', async () => {
    const ctx = setup();
    await ctx.session.start();
    const ws = ctx.socket();
    ws.open();
    ws.status('authenticated', { protocol: 2 });
    await flush();
    ctx.audio.mic(); // prima di ready: scartato
    expect(ws.binarySent()).toHaveLength(0);

    ws.status('ready', { protocol: 2 });
    ctx.audio.mic();
    expect(ws.binarySent()).toHaveLength(1);

    ctx.session.setMuted(true);
    ctx.audio.mic(0.8);
    expect(ws.binarySent()).toHaveLength(1);
    expect(ctx.events.onMicLevel).toHaveBeenLastCalledWith(0);

    ctx.session.setMuted(false);
    ctx.audio.mic(0.8);
    expect(ws.binarySent()).toHaveLength(2);
  });

  it('half-duplex: niente microfono mentre parla e per la coda di eco', async () => {
    const { ws, audio, advance, session, events } = await connected();
    ws.status('agent_start');
    expect(session.getState()).toBe('thinking');

    ws.binary(48000); // 1 s di audio
    expect(session.getState()).toBe('speaking');
    expect(audio.enqueued).toHaveLength(1);
    expect(events.onFirstAudio).toHaveBeenCalledTimes(1);

    audio.mic();
    expect(ws.binarySent()).toHaveLength(0);

    ws.status('agent_end');
    audio.pending = 0; // la riproduzione finisce
    advance(100); // poll della riproduzione
    expect(session.getState()).toBe('listening');

    audio.mic(); // ancora dentro la coda di eco (600 ms)
    expect(ws.binarySent()).toHaveLength(0);

    advance(700);
    audio.mic();
    expect(ws.binarySent()).toHaveLength(1);
  });

  it('full-duplex: il microfono resta aperto mentre parla', async () => {
    const { ws, audio } = await connected({ fullDuplex: true });
    ws.status('agent_start');
    ws.binary(48000);
    audio.mic();
    expect(ws.binarySent()).toHaveLength(1);
  });

  it('interrupt: svuota la riproduzione, avvisa il server e scarta l\'audio fino alla conferma', async () => {
    const { ws, audio, session } = await connected();
    ws.status('agent_start');
    ws.binary(48000);
    expect(session.getState()).toBe('speaking');

    expect(session.interrupt()).toBe(true);
    expect(audio.flushes).toBe(1);
    expect(ws.jsonSent().pop()).toEqual({ type: 'interrupt' });
    expect(session.getState()).toBe('listening');

    // il microfono si riapre subito
    audio.mic();
    expect(ws.binarySent()).toHaveLength(1);

    // audio vecchio in volo: scartato
    ws.binary(4800);
    expect(audio.enqueued).toHaveLength(1);

    ws.status('interrupted', { item_id: 'item_1' });
    ws.status('agent_start');
    ws.binary(4800); // nuova risposta: riprodotta
    expect(audio.enqueued).toHaveLength(2);
  });

  it('interrupt: senza conferma torna ad accettare audio dopo il timeout', async () => {
    const { ws, audio, session, advance } = await connected();
    ws.status('agent_start');
    ws.binary(4800);
    session.interrupt();
    ws.binary(4800);
    expect(audio.enqueued).toHaveLength(1);
    advance(3100);
    ws.binary(4800);
    expect(audio.enqueued).toHaveLength(2);
  });

  it('interrupt non fa nulla se l\'assistente non sta rispondendo', async () => {
    const { session, ws } = await connected();
    expect(session.interrupt()).toBe(false);
    expect(ws.jsonSent().some(m => m.type === 'interrupt')).toBe(false);
  });

  it('barge-in del server: "interrupted" ferma subito la riproduzione', async () => {
    const { ws, audio, session } = await connected({ fullDuplex: true });
    ws.status('agent_start');
    ws.binary(48000);
    ws.status('interrupted', { item_id: 'item_1' });
    expect(audio.flushes).toBe(1);
    expect(session.getState()).toBe('listening');
  });

  it('protocollo 1: audio base64 e interrupt solo locale fino a agent_end', async () => {
    const { ws, audio, session } = await connected({ protocol: null });
    expect(session.getProtocol()).toBe(1);
    ws.status('agent_start');
    ws.json({ type: 'audio', data: Buffer.from(new Uint8Array(480)).toString('base64'), chunk_index: 0 });
    expect(audio.enqueued).toHaveLength(1);
    expect(audio.enqueued[0].byteLength).toBe(480);

    session.interrupt();
    expect(ws.jsonSent().some(m => m.type === 'interrupt')).toBe(false);
    ws.json({ type: 'audio', data: Buffer.from(new Uint8Array(480)).toString('base64'), chunk_index: 1 });
    expect(audio.enqueued).toHaveLength(1); // scartato
    ws.status('agent_end');
    ws.status('agent_start');
    ws.json({ type: 'audio', data: Buffer.from(new Uint8Array(480)).toString('base64'), chunk_index: 0 });
    expect(audio.enqueued).toHaveLength(2);
  });

  it('inoltra trascrizioni, delta e tool', async () => {
    const { ws, events, session } = await connected();
    ws.json({ type: 'transcript', role: 'user', content: 'aggiungi un task', item_id: 'u1' });
    ws.json({ type: 'transcript_delta', role: 'assistant', delta: 'Fat', item_id: 'a1' });
    ws.json({ type: 'tool_call', tool_name: 'add_task', tool_args: '{"title":"x"}', call_id: 'c1' });
    expect(session.getState()).toBe('thinking');
    ws.json({ type: 'tool_output', tool_name: 'add_task', output: 'ok', call_id: 'c1' });

    expect(events.onTranscript).toHaveBeenCalledWith({ role: 'user', content: 'aggiungi un task', itemId: 'u1' });
    expect(events.onAssistantDelta).toHaveBeenCalledWith('a1', 'Fat');
    expect(events.onToolStart).toHaveBeenCalledWith({ callId: 'c1', name: 'add_task', args: '{"title":"x"}' });
    expect(events.onToolEnd).toHaveBeenCalledWith({ callId: 'c1', name: 'add_task', output: 'ok' });
  });

  it('gli errori non bloccanti diventano avvisi', async () => {
    const { ws, errors, warnings, session } = await connected();
    ws.json({ type: 'error', message: 'tool lento' });
    ws.json({ type: 'warning', message: 'rete lenta' });
    expect(errors).toEqual([]);
    expect(warnings).toEqual(['tool lento', 'rete lenta']);
    expect(session.getState()).toBe('listening');

    ws.json({ type: 'error', message: 'quota', fatal: true });
    expect(errors).toEqual(['quota']);
  });

  it.each([
    [4001, null, 'auth_failed'],
    [4003, null, 'no_voice_plan'],
    [4029, null, 'quota_exceeded'],
    [1011, null, 'server_error'],
    [1006, null, 'connection_lost'],
    [1000, 'idle_timeout', 'idle_timeout'],
    [1000, 'max_duration', 'max_duration'],
    [1000, null, 'session_closed'],
  ] as const)('chiusura %i (motivo server: %s) -> %s', async (code, serverReason, expected) => {
    const { ws, ended, audio } = await connected();
    if (serverReason) ws.status('session_ended', { reason: serverReason });
    ws.serverClose(code);
    await flush();
    expect(ended).toEqual([expected]);
    expect(audio.stopped).toBeGreaterThan(0);
  });

  it('stop(): invia end, chiude con 1000 e termina come "client"', async () => {
    const { ws, session, ended, audio } = await connected();
    await session.stop();
    expect(ws.jsonSent().pop()).toEqual({ type: 'end' });
    expect(ws.closedWith).toEqual({ code: 1000, reason: 'client_end' });
    expect(ended).toEqual(['client']);
    expect(audio.stopped).toBeGreaterThan(0);
    // un'eventuale chiusura successiva non genera un secondo evento
    ws.serverClose(1000);
    await flush();
    expect(ended).toEqual(['client']);
  });

  it('microfono non disponibile: errore e chiusura', async () => {
    const ctx = setup();
    ctx.audio.failStart = true;
    await ctx.session.start();
    const ws = ctx.socket();
    ws.open();
    ws.status('authenticated', { protocol: 2 });
    await flush();
    await flush();
    expect(ctx.ended).toEqual(['microphone_unavailable']);
    expect(ws.closedWith?.code).toBe(1000);
  });

  it('timeout di autenticazione', async () => {
    const ctx = setup();
    await ctx.session.start();
    ctx.socket().open();
    ctx.advance(20001);
    await flush();
    expect(ctx.ended).toEqual(['connection_lost']);
  });

  it('sendText interrompe la risposta in corso e invia il testo', async () => {
    const { ws, session } = await connected();
    expect(session.sendText('   ')).toBe(false);
    ws.status('agent_start');
    ws.binary(48000);
    expect(session.sendText(' ciao ')).toBe(true);
    const sent = ws.jsonSent();
    expect(sent[sent.length - 2]).toEqual({ type: 'interrupt' });
    expect(sent[sent.length - 1]).toEqual({ type: 'text', content: 'ciao' });
    expect(session.getState()).toBe('thinking');
  });

  it('invia ping periodici', async () => {
    const { ws, advance } = await connected();
    advance(25000);
    expect(ws.jsonSent().filter(m => m.type === 'ping')).toHaveLength(1);
  });
});
