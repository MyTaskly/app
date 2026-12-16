import { getValidToken } from '../src/services/authService';
import { VoiceConversation, type VoiceSnapshot } from '../src/services/voiceConversation';
import { voiceSocketUrl } from '../src/services/voiceBotService';
import { MicrophonePermissionError, openVoiceMicrophone, playVoiceWav, releaseVoiceAudio } from '../src/utils/voiceAudioDevice';

jest.mock('../src/services/authService', () => ({ getValidToken: jest.fn() }));
jest.mock('../src/services/analyticsService', () => ({
  markVoiceSpeechStopped: jest.fn(), trackVoiceChatStarted: jest.fn(), trackVoiceChatEnded: jest.fn(),
  trackVoiceChatError: jest.fn(), trackVoiceResponseTime: jest.fn(),
}));
jest.mock('../src/utils/voiceAudioDevice', () => ({
  MicrophonePermissionError: class extends Error {},
  openVoiceMicrophone: jest.fn(), playVoiceWav: jest.fn(), releaseVoiceAudio: jest.fn(),
}));

class FakeSocket {
  static OPEN = 1;
  static sockets: FakeSocket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  send = jest.fn();
  close = jest.fn();
  constructor(readonly url: string) { FakeSocket.sockets.push(this); }
  open() { this.readyState = FakeSocket.OPEN; this.onopen?.(); }
  message(payload: object) { this.onmessage?.({ data: JSON.stringify(payload) }); }
  phase(phase: string) { this.message({ type: 'status', phase }); }
}

const originalSocket = globalThis.WebSocket;
const settle = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
let micFrame: (frame: ArrayBuffer) => void;
const stopMic = jest.fn().mockResolvedValue(undefined);

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  FakeSocket.sockets = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  jest.mocked(getValidToken).mockResolvedValue('local-test-token');
  jest.mocked(openVoiceMicrophone).mockImplementation(async callback => { micFrame = callback; return stopMic; });
  jest.mocked(releaseVoiceAudio).mockResolvedValue(undefined);
  jest.mocked(playVoiceWav).mockResolvedValue(undefined);
});

afterEach(() => {
  jest.useRealTimers();
  globalThis.WebSocket = originalSocket;
});

async function connect() {
  const views: VoiceSnapshot[] = [];
  const call = new VoiceConversation(snapshot => views.push(snapshot));
  const started = call.start();
  await settle();
  const ws = FakeSocket.sockets[0];
  ws.open();
  return { call, ws, started, current: () => views[views.length - 1] };
}

test('uses the API host and forwards mic only after ready; plays every ordered frame once', async () => {
  expect(voiceSocketUrl('https://mytaskly.example/api/')).toBe('wss://mytaskly.example/api/chat/voice-bot-websocket');
  const { call, ws, started, current } = await connect();
  const pcm = new ArrayBuffer(2);
  micFrame(pcm);
  expect(ws.send).toHaveBeenCalledTimes(1); // Authentication only.
  ws.phase('authenticated');
  expect(current().state).toBe('setting_up');
  ws.phase('ready');
  await started;
  expect(current().state).toBe('ready');
  micFrame(pcm);
  expect(ws.send).toHaveBeenLastCalledWith(pcm);
  ws.phase('speech_started');
  expect(current().state).toBe('recording');
  ws.phase('speech_stopped');
  expect(current().state).toBe('processing');
  micFrame(pcm);
  expect(ws.send).toHaveBeenCalledTimes(2); // No audio/echo during a turn.
  ws.message({ type: 'audio', chunk_index: 0, data: 'AQA=' });
  ws.message({ type: 'audio', chunk_index: 1, data: 'AgA=' });
  ws.phase('audio_end');
  expect(current().state).toBe('speaking');
  ws.phase('agent_end');
  ws.message({ type: 'transcript', role: 'assistant', content: 'Ci', item_id: 'one' });
  ws.message({ type: 'transcript', role: 'assistant', content: 'Ciao', item_id: 'one' });
  await settle();
  const wav = jest.mocked(playVoiceWav).mock.calls[0][0];
  expect([...wav.subarray(44)]).toEqual([1, 0, 2, 0]);
  expect(new DataView(wav.buffer).getUint32(24, true)).toBe(24000);
  expect(current().transcripts).toEqual([{ role: 'assistant', content: 'Ciao', id: 'one' }]);
  expect(current().state).toBe('ready');
  await call.dispose();
  expect(stopMic).toHaveBeenCalledTimes(1);
  expect(releaseVoiceAudio).toHaveBeenCalledTimes(1);
});

test('mute finishes the turn with synthetic silence and disables the actual recorder', async () => {
  const { call, ws, current } = await connect();
  ws.phase('ready');
  ws.phase('speech_started');
  call.toggleMute();
  await settle();
  expect(current().isMuted).toBe(true);
  expect(stopMic).toHaveBeenCalledTimes(1);
  expect(ws.send.mock.lastCall[0]).toBeInstanceOf(ArrayBuffer);
  expect(new Uint8Array(ws.send.mock.lastCall[0]).every(sample => sample === 0)).toBe(true);
  const sent = ws.send.mock.calls.length;
  micFrame(new ArrayBuffer(2));
  expect(ws.send).toHaveBeenCalledTimes(sent);
  call.toggleMute();
  await settle();
  expect(openVoiceMicrophone).toHaveBeenCalledTimes(2);
  await call.dispose();
});

test('a quota error closes once; no reconnection consumes another request', async () => {
  const { call, ws, started, current } = await connect();
  const close = ws.onclose;
  ws.message({ type: 'error', code: 'monthly_quota' });
  close?.({ code: 4029 });
  await started;
  jest.advanceTimersByTime(120_000);
  expect(FakeSocket.sockets).toHaveLength(1);
  expect(current().problem).toBe('monthly_quota');
  expect(ws.close).toHaveBeenCalledTimes(1);
  await call.dispose();
});

test('closing while permission/start is pending never opens a socket and stops the orphan recorder', async () => {
  let finish: (stop: () => Promise<void>) => void;
  jest.mocked(openVoiceMicrophone).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const call = new VoiceConversation(jest.fn());
  const started = call.start();
  await settle();
  const stopped = call.dispose();
  finish(stopMic);
  await Promise.all([started, stopped]);
  expect(FakeSocket.sockets).toHaveLength(0);
  expect(stopMic).toHaveBeenCalledTimes(1);
});

test('microphone permission denial does not start or bill a voice session', async () => {
  jest.mocked(openVoiceMicrophone).mockRejectedValueOnce(new MicrophonePermissionError());
  const render = jest.fn();
  const call = new VoiceConversation(render);
  await call.start();
  expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'error', problem: 'permission' }));
  expect(FakeSocket.sockets).toHaveLength(0);
  await call.dispose();
});

test('handshake expires if the server socket opens but does not become ready', async () => {
  const { call, ws, started, current } = await connect();
  ws.phase('authenticated');
  jest.advanceTimersByTime(38_001);
  await started;
  expect(current().problem).toBe('unavailable');
  expect(ws.close).toHaveBeenCalledTimes(1);
  await call.dispose();
});
