import { Platform } from 'react-native';
import {
  AudioBufferQueueSourceNode,
  AudioContext,
  AudioManager,
  AudioRecorder,
} from 'react-native-audio-api';

import { floatToPcm16, pcm16ToFloat, resampleLinear, rmsLevel, VOICE_SAMPLE_RATE } from './pcm';

/**
 * Audio della chat vocale: microfono in streaming e riproduzione senza pause.
 * VoiceSession dipende solo da questa interfaccia (nei test si usa un finto motore).
 */
export interface VoiceAudioEngine {
  /** Avvia microfono e uscita audio. onMicFrame riceve PCM16 mono 24 kHz. */
  start(onMicFrame: (pcm16: ArrayBuffer, level: number) => void): Promise<void>;
  /** Ferma tutto e rilascia microfono e sessione audio. */
  stop(): Promise<void>;
  /** Accoda PCM16 mono 24 kHz da riprodurre. */
  enqueuePlayback(pcm16: ArrayBuffer): void;
  /** Interrompe subito la riproduzione scartando l'audio in coda. */
  flushPlayback(): void;
  /** Secondi di audio ancora da riprodurre (0 = in silenzio). */
  pendingPlaybackSeconds(): number;
}

// 100 ms per buffer: un buon compromesso tra latenza e numero di messaggi.
const MIC_BUFFER_SAMPLES = VOICE_SAMPLE_RATE / 10;

export class NativeVoiceAudioEngine implements VoiceAudioEngine {
  private context: AudioContext | null = null;
  private queue: AudioBufferQueueSourceNode | null = null;
  private recorder: AudioRecorder | null = null;
  private playbackEndTime = 0;

  async start(onMicFrame: (pcm16: ArrayBuffer, level: number) => void): Promise<void> {
    await this.stop();

    // Sessione audio "da chiamata": cancellazione dell'eco del sistema e uscita
    // dall'altoparlante (non dalla capsula auricolare).
    const androidCommunicationMode = Platform.OS === 'android' && Number(Platform.Version) >= 31;
    AudioManager.setSystemOptions({
      ios: {
        category: 'playAndRecord',
        mode: 'voiceChat',
        options: ['defaultToSpeaker', 'allowBluetoothHFP'],
      },
      android: androidCommunicationMode
        ? { mode: 'inCommunication', communicationDevice: 'speaker' }
        : undefined,
    });
    await AudioManager.setAudioSessionActivity(true);

    const context = new AudioContext({
      sampleRate: VOICE_SAMPLE_RATE,
      latencyHint: 'interactive',
      androidOutputProfile: 'voiceCommunication',
    });
    this.context = context;
    this.createQueue();

    const recorder = new AudioRecorder({
      androidInputPreset: 'voiceCommunication', // AEC + soppressione del rumore
      iosVoiceProcessing: true, // voice-processing I/O: AEC, NS, AGC
    });
    this.recorder = recorder;

    const registered = recorder.onAudioReady(
      { sampleRate: VOICE_SAMPLE_RATE, bufferLength: MIC_BUFFER_SAMPLES, channelCount: 1 },
      event => {
        const raw = event.buffer.getChannelData(0);
        const rate = event.buffer.sampleRate;
        const samples = rate === VOICE_SAMPLE_RATE ? raw : resampleLinear(raw, rate, VOICE_SAMPLE_RATE);
        onMicFrame(floatToPcm16(samples), rmsLevel(samples));
      }
    );
    if (registered.status === 'error') {
      throw new Error(registered.message);
    }
    recorder.onError(error => {
      console.warn('[VoiceAudio] errore microfono', error);
    });

    const started = await recorder.start();
    if (started.status === 'error') {
      throw new Error(started.message);
    }
  }

  async stop(): Promise<void> {
    const recorder = this.recorder;
    const context = this.context;
    this.recorder = null;
    this.context = null;
    this.playbackEndTime = 0;

    if (recorder) {
      recorder.clearOnAudioReady();
      recorder.clearOnError();
      try {
        if (recorder.isRecording()) {
          await recorder.stop();
        }
      } catch (error) {
        console.warn('[VoiceAudio] stop microfono fallito', error);
      }
    }
    if (this.queue) {
      try {
        this.queue.clearBuffers();
        this.queue.stop();
      } catch {
        // già fermata
      }
      this.queue = null;
    }
    if (context) {
      try {
        await context.close();
      } catch {
        // già chiuso
      }
    }
    if (recorder || context) {
      try {
        await AudioManager.setAudioSessionActivity(false);
      } catch {
        // sessione già disattivata
      }
    }
  }

  enqueuePlayback(pcm16: ArrayBuffer): void {
    const context = this.context;
    if (!context || !this.queue) return;
    const samples = pcm16ToFloat(pcm16);
    if (samples.length === 0) return;

    const buffer = context.createBuffer(1, samples.length, VOICE_SAMPLE_RATE);
    buffer.copyToChannel(samples, 0);
    this.queue.enqueueBuffer(buffer);
    this.playbackEndTime = Math.max(this.playbackEndTime, context.currentTime) + samples.length / VOICE_SAMPLE_RATE;
  }

  flushPlayback(): void {
    if (!this.queue) return;
    try {
      this.queue.clearBuffers();
    } catch (error) {
      console.warn('[VoiceAudio] clearBuffers fallito', error);
    }
    this.playbackEndTime = 0;
  }

  pendingPlaybackSeconds(): number {
    const context = this.context;
    if (!context || this.playbackEndTime <= 0) return 0;
    // currentTime segue il grafo audio: l'ultimo campione esce dall'altoparlante
    // solo dopo la latenza del dispositivo (Bluetooth compreso).
    return Math.max(0, this.playbackEndTime + outputLatencySeconds(context) - context.currentTime);
  }

  private createQueue(): void {
    if (!this.context) return;
    // Una sola sorgente per tutta la sessione: con la coda vuota produce
    // silenzio e riparte da sola al buffer successivo, senza buchi.
    const queue = this.context.createBufferQueueSource();
    queue.connect(this.context.destination);
    queue.start();
    this.queue = queue;
  }
}

/** Latenza di uscita del dispositivo, limitata a valori plausibili. */
function outputLatencySeconds(context: AudioContext): number {
  let latency = 0;
  try {
    latency = (context.outputLatency || 0) + (context.baseLatency || 0);
  } catch {
    latency = 0;
  }
  if (!Number.isFinite(latency) || latency < 0) return 0;
  return Math.min(latency, 0.5);
}

export async function requestMicrophonePermission(): Promise<boolean> {
  try {
    const current = await AudioManager.checkRecordingPermissions();
    if (current === 'Granted') return true;
    return (await AudioManager.requestRecordingPermissions()) === 'Granted';
  } catch (error) {
    console.warn('[VoiceAudio] permessi microfono', error);
    return false;
  }
}

export async function hasMicrophonePermission(): Promise<boolean> {
  try {
    return (await AudioManager.checkRecordingPermissions()) === 'Granted';
  } catch {
    return false;
  }
}
