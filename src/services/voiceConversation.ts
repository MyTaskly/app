import { VoiceBotWebSocket, type VoiceFailure, type VoicePhase } from './voiceBotService';
import {
  MicrophonePermissionError, openVoiceMicrophone, playVoiceWav, releaseVoiceAudio,
  type StopMicrophone,
} from '../utils/voiceAudioDevice';
import { PCM_BYTES_PER_SECOND, VoiceReply } from '../utils/voicePcm';

export type VoiceChatState = 'idle' | 'connecting' | 'authenticating' | 'setting_up'
  | 'ready' | 'recording' | 'processing' | 'speaking' | 'error' | 'disconnected';
export type VoiceProblem = VoiceFailure | 'microphone' | 'permission' | 'playback' | 'response_timeout';
export type ActiveTool = { name: string; status: 'running' | 'complete' };
export type VoiceTranscript = { id?: string; role: 'user' | 'assistant'; content: string };
export type VoiceSnapshot = {
  state: VoiceChatState;
  problem: VoiceProblem | null;
  isMuted: boolean;
  activeTools: ActiveTool[];
  transcripts: VoiceTranscript[];
};
export const emptyVoiceSnapshot: VoiceSnapshot = {
  state: 'idle', problem: null, isMuted: false, activeTools: [], transcripts: [],
};

const TURN_TIMEOUT = 60_000;
const SILENCE_TAIL = new ArrayBuffer(Math.round(PCM_BYTES_PER_SECOND * 0.8));

/** Owns the mic, socket, and playback for one voice call, independently of renders. */
export class VoiceConversation {
  private view: VoiceSnapshot = emptyVoiceSnapshot;
  private active = true;
  private ready = false;
  private audioOpened = false;
  private microphone: StopMicrophone | null = null;
  private micWork = Promise.resolve();
  private playbackWork = Promise.resolve();
  private playbackAbort = new AbortController();
  private playing = 0;
  private waitingForAgent = false;
  private turnTimer: ReturnType<typeof setTimeout> | undefined;
  private disposal: Promise<void> | null = null;
  private readonly reply = new VoiceReply();
  private readonly socket: VoiceBotWebSocket;

  constructor(private readonly render: (snapshot: VoiceSnapshot) => void) {
    this.socket = new VoiceBotWebSocket({
      onOpen: () => this.update({ state: 'authenticating' }),
      onPhase: phase => this.onPhase(phase),
      onAudio: (data, index) => this.onAudio(data, index),
      onTranscript: (role, content, id) => {
        const item = { role, content, id };
        const rows = this.view.transcripts;
        const existing = id ? rows.findIndex(row => row.id === id && row.role === role) : -1;
        this.update({ transcripts: existing >= 0 ? rows.map((row, i) => i === existing ? item : row)
          : [...rows.slice(-49), item] });
      },
      onTool: (name, complete) => {
        const tools = [...this.view.activeTools];
        if (complete) {
          const index = tools.findIndex(tool => tool.name === name && tool.status === 'running');
          if (index >= 0) tools[index] = { name, status: 'complete' };
        } else {
          this.waitForAgent();
          tools.push({ name, status: 'running' });
        }
        this.update({ activeTools: tools.slice(-24) });
      },
      onFailure: problem => this.fail(problem),
    });
  }

  get isActive(): boolean { return this.active; }

  private update(patch: Partial<VoiceSnapshot>): void {
    if (!this.active) return;
    this.view = { ...this.view, ...patch };
    this.render(this.view);
  }

  async start(): Promise<void> {
    if (!this.active) return;
    this.update({ state: 'connecting' });
    await this.scheduleMicrophone();
    if (this.active) await this.socket.connect();
  }

  private scheduleMicrophone(): Promise<void> {
    this.micWork = this.micWork.then(async () => {
      if (!this.active || this.view.isMuted) {
        const stop = this.microphone;
        this.microphone = null;
        await stop?.();
      } else if (!this.microphone) {
        this.audioOpened = true;
        this.microphone = await openVoiceMicrophone(frame => {
          if (this.active && this.ready && !this.view.isMuted && !this.waitingForAgent
              && !this.reply.pending && !this.playing) {
            this.socket.sendAudio(frame);
          }
        }, () => this.fail('microphone'));
        // Mute, close or background may happen while native start is pending.
        if (!this.active || this.view.isMuted) {
          const stop = this.microphone;
          this.microphone = null;
          await stop();
        }
      }
    }).catch(error => this.fail(error instanceof MicrophonePermissionError ? 'permission' : 'microphone'));
    return this.micWork;
  }

  toggleMute(): void {
    if (!this.active || !this.ready) return;
    const muted = !this.view.isMuted;
    if (muted && this.view.state === 'recording') {
      // Let server VAD finish the current utterance without recording more audio.
      this.socket.sendAudio(SILENCE_TAIL);
      this.waitForAgent();
    }
    this.update({ isMuted: muted });
    void this.scheduleMicrophone();
  }

  private waitForAgent(): void {
    this.waitingForAgent = true;
    clearTimeout(this.turnTimer);
    this.turnTimer = setTimeout(() => this.fail('response_timeout'), TURN_TIMEOUT);
    if (!this.playing) this.update({ state: 'processing', problem: null });
  }

  private settleTurn(): void {
    if (this.playing || this.reply.pending || this.waitingForAgent) return;
    this.update({ state: 'ready' });
  }

  private onPhase(phase: VoicePhase): void {
    switch (phase) {
      case 'authenticated':
        this.update({ state: 'setting_up' });
        break;
      case 'ready':
        this.ready = true;
        this.update({ state: 'ready' });
        break;
      case 'speech_started':
        if (!this.view.isMuted && !this.waitingForAgent && !this.playing) {
          this.update({ state: 'recording', problem: null });
        }
        break;
      case 'speech_stopped':
      case 'agent_start':
        this.waitForAgent();
        break;
      case 'agent_end':
        if (this.view.activeTools.some(tool => tool.status === 'running')) break;
        this.waitingForAgent = false;
        if (!this.reply.pending) clearTimeout(this.turnTimer);
        this.settleTurn();
        break;
      case 'audio_end':
        this.playReply();
        break;
      case 'interrupted':
        this.reply.clear();
        this.playbackAbort.abort();
        this.playbackAbort = new AbortController();
        this.playing = 0;
        this.waitingForAgent = false;
        clearTimeout(this.turnTimer);
        this.settleTurn();
        break;
    }
  }

  private onAudio(data: string, index: number): void {
    try {
      this.reply.append(data, index);
      this.waitForAgent();
    } catch {
      this.fail('playback');
    }
  }

  private playReply(): void {
    const wav = this.reply.finish();
    if (!wav) return;
    const { signal } = this.playbackAbort;
    this.playing++;
    this.update({ state: 'speaking' });
    this.playbackWork = this.playbackWork.then(async () => {
      if (signal.aborted) return;
      try {
        await playVoiceWav(wav, signal);
      } catch {
        if (!signal.aborted) this.update({ problem: 'playback' });
      } finally {
        if (!signal.aborted) {
          this.playing--;
          if (this.waitingForAgent) this.update({ state: 'processing' });
          else this.settleTurn();
        }
      }
    });
  }

  private fail(problem: VoiceProblem): void {
    if (!this.active) return;
    this.update({ state: problem === 'disconnected' ? 'disconnected' : 'error', problem });
    void this.dispose();
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.active = false;
    this.socket.disconnect();
    this.playbackAbort.abort();
    this.reply.clear();
    clearTimeout(this.turnTimer);
    this.disposal = this.scheduleMicrophone().then(async () => {
      await this.playbackWork;
      if (this.audioOpened) await releaseVoiceAudio().catch(() => {});
    });
    return this.disposal;
  }
}
