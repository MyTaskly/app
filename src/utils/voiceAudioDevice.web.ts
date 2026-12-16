import { PCM_BYTES_PER_SECOND, PCM_SAMPLE_RATE } from './voicePcm';

export type StopMicrophone = () => Promise<void>;
export class MicrophonePermissionError extends Error {}
let context: AudioContext | null = null;
let registered: Promise<void> | null = null;

const workletSource = `
class MyTasklyMic extends AudioWorkletProcessor {
  constructor() { super(); this.reset(); }
  reset() { this.frame = new ArrayBuffer(2048); this.view = new DataView(this.frame); this.offset = 0; }
  process(inputs) {
    const samples = inputs[0]?.[0];
    if (!samples) return true;
    for (const sample of samples) {
      const pcm = Math.max(-1, Math.min(1, sample));
      this.view.setInt16(this.offset, pcm * (pcm < 0 ? 32768 : 32767), true);
      this.offset += 2;
      if (this.offset === this.frame.byteLength) {
        this.port.postMessage(this.frame, [this.frame]);
        this.reset();
      }
    }
    return true;
  }
}
registerProcessor('mytaskly-mic', MyTasklyMic);
`;

export async function openVoiceMicrophone(
  onFrame: (frame: ArrayBuffer) => void, onError: () => void,
): Promise<StopMicrophone> {
  if (!globalThis.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone requires a supported browser and HTTPS');
  }
  const audio = context ??= new AudioContext({ sampleRate: PCM_SAMPLE_RATE });
  if (audio.sampleRate !== PCM_SAMPLE_RATE || !audio.audioWorklet) throw new Error('Unsupported audio input');
  void audio.resume().catch(() => {});
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true } });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotAllowedError') throw new MicrophonePermissionError();
    throw error;
  }
  try {
    if (!registered) {
      const url = URL.createObjectURL(new Blob([workletSource], { type: 'text/javascript' }));
      registered = audio.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    }
    await registered;
    const source = audio.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(audio, 'mytaskly-mic', { channelCount: 1 });
    node.port.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => onFrame(data);
    node.onprocessorerror = onError;
    for (const track of stream.getTracks()) track.addEventListener('ended', onError);
    source.connect(node);
    node.connect(audio.destination); // The worklet emits only silence on its audio output.
    return async () => {
      node.port.onmessage = null;
      node.port.close();
      source.disconnect();
      node.disconnect();
      for (const track of stream.getTracks()) {
        track.removeEventListener('ended', onError);
        track.stop();
      }
    };
  } catch (error) {
    for (const track of stream.getTracks()) track.stop();
    throw error;
  }
}

export async function playVoiceWav(wav: Uint8Array, signal: AbortSignal): Promise<void> {
  const audio = context;
  if (signal.aborted) return;
  if (!audio) throw new Error('Audio output unavailable');
  const buffer = await audio.decodeAudioData(Uint8Array.from(wav).buffer);
  if (signal.aborted) return;
  const source = audio.createBufferSource();
  source.buffer = buffer;
  source.connect(audio.destination);
  void audio.resume().catch(() => {});
  try {
    await new Promise<void>((resolve, reject) => {
      const complete = () => finish();
      const finish = (error?: Error) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', complete);
        if (error) reject(error); else resolve();
      };
      const timer = setTimeout(() => finish(new Error('Audio playback timed out')),
        5_000 + (wav.length - 44) * 1000 / PCM_BYTES_PER_SECOND);
      signal.addEventListener('abort', complete, { once: true });
      source.onended = complete;
      try { source.start(); } catch { finish(new Error('Audio playback failed')); }
    });
  } finally {
    source.onended = null;
    try { source.stop(); } catch { /* Already stopped. */ }
    source.disconnect();
  }
}

export async function releaseVoiceAudio(): Promise<void> {
  const audio = context;
  context = null;
  registered = null;
  if (audio && audio.state !== 'closed') await audio.close();
}
