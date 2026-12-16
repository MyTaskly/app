import { VoiceProcessor } from '@picovoice/react-native-voice-processor';
import { createAudioPlayer, requestRecordingPermissionsAsync, setAudioModeAsync } from 'expo-audio';
import { cacheDirectory, deleteAsync, EncodingType, writeAsStringAsync } from 'expo-file-system';
import { bytesToBase64, encodePcm, PCM_BYTES_PER_SECOND, PCM_SAMPLE_RATE } from './voicePcm';

export type StopMicrophone = () => Promise<void>;
export class MicrophonePermissionError extends Error {}

export async function openVoiceMicrophone(
  onFrame: (frame: ArrayBuffer) => void, onError: () => void,
): Promise<StopMicrophone> {
  if (!(await requestRecordingPermissionsAsync()).granted) throw new MicrophonePermissionError();
  await setAudioModeAsync({
    allowsRecording: true,
    playsInSilentMode: true,
    shouldPlayInBackground: false,
    shouldRouteThroughEarpiece: false,
  });
  const processor = VoiceProcessor.instance;
  let warmup = 2;
  const frameListener = (samples: number[]) => {
    if (warmup > 0) { warmup--; return; }
    onFrame(encodePcm(samples));
  };
  const stop = async () => {
    processor.removeFrameListener(frameListener);
    processor.removeErrorListener(onError);
    if (await processor.isRecording()) await processor.stop();
  };
  processor.addFrameListener(frameListener);
  processor.addErrorListener(onError);
  try {
    await processor.start(1024, PCM_SAMPLE_RATE);
    return stop;
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
}

let fileSequence = 0;

export async function playVoiceWav(wav: Uint8Array, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  if (!cacheDirectory) throw new Error('Audio cache unavailable');
  const path = `${cacheDirectory}voice-reply-${Date.now()}-${fileSequence++}.wav`;
  let player: ReturnType<typeof createAudioPlayer> | undefined;
  try {
    await writeAsStringAsync(path, bytesToBase64(wav), { encoding: EncodingType.Base64 });
    if (signal.aborted) return;
    player = createAudioPlayer({ uri: path }, 100);
    const audioPlayer = player;
    await new Promise<void>((resolve, reject) => {
      const abort = () => finish();
      const finish = (error?: Error) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        subscription.remove();
        if (error) reject(error); else resolve();
      };
      const timer = setTimeout(
        () => finish(new Error('Audio playback timed out')),
        8_000 + (wav.length - 44) * 1000 / PCM_BYTES_PER_SECOND,
      );
      const subscription = audioPlayer.addListener('playbackStatusUpdate', status => {
        if (status.didJustFinish) finish();
        else if (status.playbackState === 'failed') finish(new Error('Audio playback failed'));
      });
      signal.addEventListener('abort', abort, { once: true });
      try { audioPlayer.play(); } catch { finish(new Error('Audio playback failed')); }
    });
  } finally {
    try { player?.remove(); } finally { await deleteAsync(path, { idempotent: true }).catch(() => {}); }
  }
}

export async function releaseVoiceAudio(): Promise<void> {
  await setAudioModeAsync({ allowsRecording: false });
}
