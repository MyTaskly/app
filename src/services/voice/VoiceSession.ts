import type { VoiceAudioEngine } from './audioEngine';
import { base64ToArrayBuffer } from './pcm';
import {
  CLOSE_NORMAL,
  endReasonFromClose,
  parseServerMessage,
  VOICE_PROTOCOL_VERSION,
  type VoiceEndReason,
  type VoiceServerMessage,
  type VoiceStatusMessage,
} from './voiceProtocol';

/**
 * Una sessione di chat vocale: WebSocket, protocollo e coordinamento audio.
 *
 * Modalità half-duplex (predefinita): mentre l'assistente parla, e per un breve
 * margine dopo, il microfono non viene inviato. Così il modello non sente mai
 * la propria voce dall'altoparlante e non si interrompe da solo, anche sui
 * telefoni con una cancellazione dell'eco scarsa. Per interrompere l'assistente
 * l'utente tocca il pulsante (interrupt()).
 *
 * Modalità full-duplex: il microfono resta aperto e ci si affida alla
 * cancellazione dell'eco del sistema; il server interrompe la risposta quando
 * l'utente parla sopra (barge-in).
 */

export type VoiceSessionState =
  | 'idle'
  | 'connecting'
  | 'authenticating'
  | 'setting_up'
  | 'listening'
  | 'user_speaking'
  | 'thinking'
  | 'speaking'
  | 'ended';

export interface VoiceToolEvent {
  callId: string;
  name: string;
  args?: string;
  output?: string;
}

export interface VoiceReadyInfo {
  protocol: number;
  toolsAvailable: boolean;
  maxSessionSeconds?: number;
}

export interface VoiceSessionEvents {
  onStateChange?(state: VoiceSessionState): void;
  onReady?(info: VoiceReadyInfo): void;
  onTranscript?(entry: { role: 'user' | 'assistant'; content: string; itemId?: string | null }): void;
  onAssistantDelta?(itemId: string | null, delta: string): void;
  onToolStart?(tool: VoiceToolEvent): void;
  onToolEnd?(tool: VoiceToolEvent): void;
  /** Problemi non bloccanti: la sessione continua. */
  onWarning?(message: string): void;
  /** Errore bloccante: segue sempre onEnded. */
  onError?(message: string): void;
  onEnded?(reason: VoiceEndReason): void;
  onMicLevel?(level: number): void;
  onSpeechStopped?(): void;
  /** Primo audio di una risposta (per misurare la latenza). */
  onFirstAudio?(): void;
}

/** Il sottoinsieme di WebSocket usato (permette un finto socket nei test). */
export interface WebSocketLike {
  binaryType: string;
  readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export interface VoiceSessionOptions {
  url: string;
  getToken: () => Promise<string | null>;
  audio: VoiceAudioEngine;
  events?: VoiceSessionEvents;
  fullDuplex?: boolean;
  /** Margine dopo la fine della riproduzione prima di riaprire il microfono. */
  echoTailMs?: number;
  authTimeoutMs?: number;
  pingIntervalMs?: number;
  playbackPollMs?: number;
  createWebSocket?: (url: string) => WebSocketLike;
  now?: () => number;
}

const WS_OPEN = 1;
// La latenza del dispositivo è già inclusa in pendingPlaybackSeconds(): qui basta
// coprire riverbero e granularità del controllo (100 ms). Più lungo taglierebbe
// l'inizio delle risposte rapide dell'utente ("sì", "no").
const DEFAULT_ECHO_TAIL_MS = 250;
const DEFAULT_AUTH_TIMEOUT_MS = 20000;
const DEFAULT_PING_INTERVAL_MS = 25000;
const DEFAULT_PLAYBACK_POLL_MS = 100;
// Se la conferma di interrupt non arriva, si torna comunque ad accettare audio.
const INTERRUPT_ACK_TIMEOUT_MS = 3000;
const LEGACY_INTERRUPT_DROP_MS = 15000;

function toArrayBuffer(data: unknown): ArrayBuffer | null {
  if (data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
  }
  return null;
}

export class VoiceSession {
  private readonly events: VoiceSessionEvents;
  private readonly echoTailMs: number;
  private readonly now: () => number;

  private ws: WebSocketLike | null = null;
  private state: VoiceSessionState = 'idle';
  private protocol = 1;
  private muted = false;
  private ready = false;
  private ended = false;
  private clientClosing = false;
  private serverEndReason: string | null = null;

  private audioStarted = false;
  private responseActive = false;
  private playbackActive = false;
  private lastPlaybackEnd = 0;
  private awaitingFirstAudio = true;
  private dropServerAudio = false;
  private toolCounter = 0;

  private authTimer: ReturnType<typeof setTimeout> | null = null;
  private dropTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private playbackTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: VoiceSessionOptions) {
    this.events = options.events ?? {};
    this.echoTailMs = options.echoTailMs ?? DEFAULT_ECHO_TAIL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  getState(): VoiceSessionState {
    return this.state;
  }

  getProtocol(): number {
    return this.protocol;
  }

  isMuted(): boolean {
    return this.muted;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  async start(): Promise<void> {
    if (this.state !== 'idle') {
      throw new Error('VoiceSession già avviata');
    }
    this.setState('connecting');

    const token = await this.options.getToken();
    if (this.ended) return;
    if (!token) {
      this.events.onError?.('Sessione scaduta: effettua di nuovo l\'accesso.');
      await this.finish('auth_failed');
      return;
    }

    const create = this.options.createWebSocket ?? ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
    let ws: WebSocketLike;
    try {
      ws = create(this.options.url);
    } catch {
      this.events.onError?.('Impossibile connettersi al server.');
      await this.finish('connection_lost');
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      if (this.ended) return;
      this.setState('authenticating');
      this.sendJson({ type: 'auth', token: `Bearer ${token}`, protocol: VOICE_PROTOCOL_VERSION });
      this.authTimer = setTimeout(() => {
        if (!this.ready) {
          void this.fail('Il server non risponde.', 'connection_lost');
        }
      }, this.options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS);
    };
    ws.onmessage = event => this.handleMessage(event.data);
    ws.onerror = () => {
      // segue sempre onclose, che decide il motivo della chiusura
    };
    ws.onclose = event => {
      void this.handleClose(event.code, event.reason);
    };
  }

  /** Chiusura voluta dall'utente. */
  async stop(): Promise<void> {
    if (this.ended) return;
    this.clientClosing = true;
    if (this.ws && this.ws.readyState === WS_OPEN) {
      this.sendJson({ type: 'end' });
    }
    try {
      this.ws?.close(CLOSE_NORMAL, 'client_end');
    } catch {
      // già chiuso
    }
    await this.finish('client');
  }

  /** Interrompe la risposta in corso (tocco dell'utente). */
  interrupt(): boolean {
    if (this.ended || !this.ready) return false;
    if (!this.playbackActive && !this.responseActive && this.state !== 'speaking') {
      return false;
    }
    this.options.audio.flushPlayback();
    this.playbackActive = false;
    // la riproduzione è ferma: il microfono può riaprirsi subito
    this.lastPlaybackEnd = this.now() - this.echoTailMs;
    this.startDropping(this.protocol >= 2 ? INTERRUPT_ACK_TIMEOUT_MS : LEGACY_INTERRUPT_DROP_MS);
    if (this.protocol >= 2) {
      this.sendJson({ type: 'interrupt' });
    }
    this.setState('listening');
    return true;
  }

  /** Invia un messaggio scritto durante la sessione vocale. */
  sendText(content: string): boolean {
    const text = content.trim();
    if (!text || !this.ready || this.ended) return false;
    if (this.state === 'speaking') {
      this.interrupt();
    }
    this.sendJson({ type: 'text', content: text });
    this.setState('thinking');
    return true;
  }

  // ── messaggi dal server ───────────────────────────────────────────

  private handleMessage(data: unknown): void {
    if (this.ended) return;
    if (typeof data !== 'string') {
      const buffer = toArrayBuffer(data);
      if (buffer) this.handleServerAudio(buffer);
      return;
    }
    const message = parseServerMessage(data);
    if (message) this.dispatch(message);
  }

  private dispatch(message: VoiceServerMessage): void {
    switch (message.type) {
      case 'status':
        this.handleStatus(message);
        break;
      case 'audio':
        if (message.data) this.handleServerAudio(base64ToArrayBuffer(message.data));
        break;
      case 'transcript':
        if (message.content) {
          this.events.onTranscript?.({ role: message.role, content: message.content, itemId: message.item_id });
        }
        break;
      case 'transcript_delta':
        if (message.delta) this.events.onAssistantDelta?.(message.item_id ?? null, message.delta);
        break;
      case 'tool_call':
        this.toolCounter += 1;
        if (this.state === 'listening' || this.state === 'user_speaking') this.setState('thinking');
        this.events.onToolStart?.({
          callId: message.call_id || `${message.tool_name}-${this.toolCounter}`,
          name: message.tool_name,
          args: message.tool_args,
        });
        break;
      case 'tool_output':
        this.events.onToolEnd?.({
          callId: message.call_id || `${message.tool_name}-${this.toolCounter}`,
          name: message.tool_name,
          output: message.output,
        });
        break;
      case 'warning':
        if (message.message) this.events.onWarning?.(message.message);
        break;
      case 'error':
        // Gli errori bloccanti sono sempre seguiti dalla chiusura del socket,
        // che ne riporta il motivo: qui basta segnalarli.
        if (message.fatal === true) {
          this.events.onError?.(message.message);
        } else if (message.message) {
          this.events.onWarning?.(message.message);
        }
        break;
      default:
        break;
    }
  }

  private handleStatus(message: VoiceStatusMessage): void {
    switch (message.phase) {
      case 'authenticated':
        this.protocol = typeof message.protocol === 'number' ? message.protocol : 1;
        this.setState('setting_up');
        void this.startAudio();
        break;
      case 'ready':
        this.clearAuthTimer();
        this.ready = true;
        this.events.onReady?.({
          protocol: this.protocol,
          toolsAvailable: message.tools_available !== false,
          maxSessionSeconds: message.max_session_seconds,
        });
        this.setState('listening');
        this.startTimers();
        break;
      case 'speech_started':
        if (this.state !== 'speaking') this.setState('user_speaking');
        break;
      case 'speech_stopped':
        this.events.onSpeechStopped?.();
        if (this.state === 'user_speaking') this.setState('thinking');
        break;
      case 'agent_start':
        this.responseActive = true;
        this.awaitingFirstAudio = true;
        if (this.state === 'listening' || this.state === 'user_speaking') this.setState('thinking');
        break;
      case 'agent_end':
        this.responseActive = false;
        if (this.protocol < 2 && this.dropServerAudio) {
          // protocollo 1: la risposta interrotta localmente è finita
          this.stopDropping();
        }
        if (this.state === 'thinking' && !this.playbackActive) this.setState('listening');
        break;
      case 'interrupted':
        // conferma del nostro interrupt o barge-in rilevato dal server
        this.options.audio.flushPlayback();
        this.playbackActive = false;
        this.lastPlaybackEnd = this.now() - this.echoTailMs;
        this.stopDropping();
        if (this.state === 'speaking') this.setState('listening');
        break;
      case 'session_ended':
        this.serverEndReason = message.reason ?? null;
        break;
      default:
        break;
    }
  }

  private handleServerAudio(buffer: ArrayBuffer): void {
    if (this.dropServerAudio || !this.audioStarted || buffer.byteLength === 0) return;
    this.options.audio.enqueuePlayback(buffer);
    this.playbackActive = true;
    if (this.awaitingFirstAudio) {
      this.awaitingFirstAudio = false;
      this.events.onFirstAudio?.();
    }
    if (this.state !== 'speaking') this.setState('speaking');
  }

  // ── microfono ─────────────────────────────────────────────────────

  private async startAudio(): Promise<void> {
    try {
      await this.options.audio.start((pcm, level) => this.handleMicFrame(pcm, level));
      this.audioStarted = true;
      if (this.ended) {
        await this.options.audio.stop();
      }
    } catch (error) {
      console.warn('[VoiceSession] avvio audio fallito', error);
      await this.fail('Impossibile usare il microfono.', 'microphone_unavailable');
    }
  }

  private handleMicFrame(pcm: ArrayBuffer, level: number): void {
    if (this.ended) return;
    const echoWindow = !this.options.fullDuplex && this.isEchoWindow();
    this.events.onMicLevel?.(this.muted || echoWindow ? 0 : level);
    if (!this.ready || this.muted || echoWindow) return;
    if (!this.ws || this.ws.readyState !== WS_OPEN) return;
    this.ws.send(pcm);
  }

  private isEchoWindow(): boolean {
    if (this.playbackActive || this.options.audio.pendingPlaybackSeconds() > 0) return true;
    return this.now() < this.lastPlaybackEnd + this.echoTailMs;
  }

  private pollPlayback(): void {
    if (!this.playbackActive) return;
    if (this.options.audio.pendingPlaybackSeconds() > 0) return;
    this.playbackActive = false;
    this.lastPlaybackEnd = this.now();
    if (this.state === 'speaking') {
      this.setState(this.responseActive ? 'thinking' : 'listening');
    }
  }

  // ── utilità ───────────────────────────────────────────────────────

  private startDropping(timeoutMs: number): void {
    this.dropServerAudio = true;
    if (this.dropTimer) clearTimeout(this.dropTimer);
    this.dropTimer = setTimeout(() => this.stopDropping(), timeoutMs);
  }

  private stopDropping(): void {
    this.dropServerAudio = false;
    if (this.dropTimer) {
      clearTimeout(this.dropTimer);
      this.dropTimer = null;
    }
  }

  private startTimers(): void {
    if (!this.playbackTimer) {
      this.playbackTimer = setInterval(
        () => this.pollPlayback(),
        this.options.playbackPollMs ?? DEFAULT_PLAYBACK_POLL_MS
      );
    }
    if (!this.pingTimer) {
      this.pingTimer = setInterval(() => {
        if (this.ws && this.ws.readyState === WS_OPEN) this.sendJson({ type: 'ping' });
      }, this.options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
    }
  }

  private clearAuthTimer(): void {
    if (this.authTimer) {
      clearTimeout(this.authTimer);
      this.authTimer = null;
    }
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch (error) {
      console.warn('[VoiceSession] invio fallito', error);
    }
  }

  private setState(state: VoiceSessionState): void {
    if (this.state === state || (this.ended && state !== 'ended')) return;
    this.state = state;
    this.events.onStateChange?.(state);
  }

  private async handleClose(code: number, reason?: string): Promise<void> {
    if (this.ended) return;
    const endReason: VoiceEndReason = this.clientClosing
      ? 'client'
      : endReasonFromClose(code, this.serverEndReason ?? reason ?? null);
    await this.finish(endReason);
  }

  private async fail(message: string, reason: VoiceEndReason): Promise<void> {
    if (this.ended) return;
    this.events.onError?.(message);
    this.clientClosing = true;
    try {
      this.ws?.close(CLOSE_NORMAL, 'client_error');
    } catch {
      // già chiuso
    }
    await this.finish(reason);
  }

  private async finish(reason: VoiceEndReason): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.clearAuthTimer();
    this.stopDropping();
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.playbackTimer) clearInterval(this.playbackTimer);
    this.pingTimer = null;
    this.playbackTimer = null;

    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
    }

    try {
      await this.options.audio.stop();
    } catch (error) {
      console.warn('[VoiceSession] stop audio fallito', error);
    }
    this.state = 'ended';
    this.events.onStateChange?.('ended');
    this.events.onEnded?.(reason);
  }
}
