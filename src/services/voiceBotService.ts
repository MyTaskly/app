import { API_BASE_URL } from '../constants/authConstants';
import { getValidToken } from './authService';
import {
  markVoiceSpeechStopped,
  trackVoiceChatEnded,
  trackVoiceChatError,
  trackVoiceChatStarted,
  trackVoiceResponseTime,
} from './analyticsService';

export type VoicePhase = 'authenticated' | 'ready' | 'speech_started' | 'speech_stopped'
  | 'interrupted' | 'audio_end' | 'agent_start' | 'agent_end';

export type VoiceFailure = 'authentication' | 'plan' | 'monthly_quota' | 'unavailable' | 'disconnected';

type VoiceChatCallbacks = {
  onOpen: () => void;
  onPhase: (phase: VoicePhase) => void;
  onAudio: (data: string, index: number) => void;
  onTranscript: (role: 'user' | 'assistant', content: string, id?: string) => void;
  onTool: (name: string, complete: boolean) => void;
  onFailure: (failure: VoiceFailure) => void;
};

const PHASES: ReadonlySet<unknown> = new Set<VoicePhase>([
  'authenticated', 'ready', 'speech_started', 'speech_stopped',
  'interrupted', 'audio_end', 'agent_start', 'agent_end',
]);
const HANDSHAKE_TIMEOUT_MS = 38_000;
const MAX_OUTGOING_BUFFER = 96_000;

export function voiceSocketUrl(base: string): string {
  const url = base.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/?#\s]+(?:\/[^?#\s]*)?$/i.test(url)) {
    throw new Error('Invalid voice API base URL');
  }
  return `${url.replace(/^http/i, 'ws')}/chat/voice-bot-websocket`;
}

/** One socket per user-initiated session. Never reconnects or replays a turn. */
export class VoiceBotWebSocket {
  private socket: WebSocket | null = null;
  private closed = false;
  private ready = false;
  private handshake: Promise<boolean> | null = null;
  private settle: ((ready: boolean) => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private shouldTrackResponse = false;

  constructor(private readonly callbacks: VoiceChatCallbacks) {}

  connect(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (this.handshake) return this.handshake;
    this.handshake = new Promise(resolve => { this.settle = resolve; });
    this.timer = setTimeout(() => this.fail('unavailable'), HANDSHAKE_TIMEOUT_MS);
    void this.open();
    return this.handshake;
  }

  private async open(): Promise<void> {
    try {
      const token = await getValidToken();
      if (this.closed) return;
      if (!token) return this.fail('authentication');
      const url = voiceSocketUrl(API_BASE_URL);
      const ws = new WebSocket(url);
      this.socket = ws;
      ws.onopen = () => {
        if (this.closed) return;
        this.callbacks.onOpen();
        const bareToken = token.replace(/^Bearer\s+/i, '');
        this.send(JSON.stringify({ type: 'auth', token: `Bearer ${bareToken}` }));
      };
      ws.onmessage = event => this.receive(event.data);
      // React Native sends a close event after an error. Use it to preserve
      // authentication/quota reasons; the handshake timer bounds failed opens.
      ws.onerror = () => {};
      ws.onclose = ({ code }) => {
        this.fail(code === 4003 ? 'plan' : code === 4029 ? 'monthly_quota'
          : code === 4001 ? 'authentication' : this.ready ? 'disconnected' : 'unavailable');
      };
    } catch {
      this.fail('unavailable');
    }
  }

  private finishHandshake(ready: boolean): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.settle?.(ready);
    this.settle = null;
  }

  private fail(failure: VoiceFailure): void {
    if (this.closed) return;
    this.disconnect();
    trackVoiceChatError(failure);
    this.callbacks.onFailure(failure);
  }

  private receive(data: unknown): void {
    if (this.closed || typeof data !== 'string' || data.length > 500_000) return;
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(data);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      payload = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (payload.type === 'error') {
      // Retain compatibility with servers that predate machine-readable codes.
      const message = typeof payload.message === 'string' ? payload.message.toLowerCase() : '';
      if (payload.code === 'plan' || message.includes('not available on your current plan')) {
        this.fail('plan');
      } else if (payload.code === 'monthly_quota' || message.includes('monthly voice request quota')) {
        this.fail('monthly_quota');
      } else {
        this.fail(payload.code === 'authentication' ? 'authentication' : 'unavailable');
      }
      return;
    }
    if (payload.type === 'done') return this.fail('disconnected');
    if (payload.type === 'status' && PHASES.has(payload.phase)) {
      const phase = payload.phase as VoicePhase;
      if (phase === 'ready') {
        if (this.ready) return;
        this.ready = true;
        this.finishHandshake(true);
        trackVoiceChatStarted();
      } else if (phase !== 'authenticated' && !this.ready) {
        return;
      }
      if (phase === 'speech_stopped') {
        markVoiceSpeechStopped();
        this.shouldTrackResponse = true;
      }
      this.callbacks.onPhase(phase);
      return;
    }
    if (!this.ready) return;
    if (payload.type === 'audio' && typeof payload.data === 'string'
        && typeof payload.chunk_index === 'number' && Number.isSafeInteger(payload.chunk_index)
        && payload.chunk_index >= 0) {
      if (this.shouldTrackResponse) {
        trackVoiceResponseTime();
        this.shouldTrackResponse = false;
      }
      this.callbacks.onAudio(payload.data, payload.chunk_index);
    } else if (payload.type === 'transcript' && (payload.role === 'user' || payload.role === 'assistant')
        && typeof payload.content === 'string' && payload.content.trim()) {
      this.callbacks.onTranscript(payload.role, payload.content,
        typeof payload.item_id === 'string' ? payload.item_id : undefined);
    } else if ((payload.type === 'tool_call' || payload.type === 'tool_output')
        && typeof payload.tool_name === 'string') {
      this.callbacks.onTool(payload.tool_name, payload.type === 'tool_output');
    }
  }

  private send(data: string | ArrayBuffer): void {
    if (this.closed || this.socket?.readyState !== WebSocket.OPEN) return;
    try {
      this.socket.send(data);
    } catch {
      this.fail('disconnected');
    }
  }

  sendAudio(pcm16: ArrayBuffer): void {
    if (!this.ready || !this.socket || this.socket.bufferedAmount > MAX_OUTGOING_BUFFER) return;
    if (pcm16.byteLength > 0 && pcm16.byteLength <= 48_000 && pcm16.byteLength % 2 === 0) {
      this.send(pcm16);
    }
  }

  disconnect(): void {
    if (this.closed) return;
    this.closed = true;
    this.finishHandshake(false);
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try { ws.close(1000); } catch { /* Browser socket may already be closed. */ }
    }
    if (this.ready) trackVoiceChatEnded();
    this.ready = false;
  }
}
