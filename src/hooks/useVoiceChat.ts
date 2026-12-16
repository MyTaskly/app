import { useCallback, useEffect, useRef, useState } from 'react';

import { API_BASE_URL } from '../constants/authConstants';
import {
  markVoiceSpeechStopped,
  trackVoiceChatEnded,
  trackVoiceChatError,
  trackVoiceChatStarted,
  trackVoiceResponseTime,
} from '../services/analyticsService';
import { getValidToken } from '../services/authService';
import SyncManager from '../services/SyncManager';
import {
  hasMicrophonePermission,
  NativeVoiceAudioEngine,
  requestMicrophonePermission,
  type VoiceAudioEngine,
} from '../services/voice/audioEngine';
import { VoiceSession, type VoiceSessionState } from '../services/voice/VoiceSession';
import {
  describeEndReason,
  toolLabel,
  VOICE_WS_PATH,
  type VoiceEndReason,
} from '../services/voice/voiceProtocol';

/** Stati della chat vocale mostrati dall'interfaccia. */
export type VoiceChatState =
  | 'idle' // nessuna sessione
  | 'connecting'
  | 'authenticating'
  | 'setting_up' // il server prepara assistente e strumenti
  | 'ready' // in ascolto
  | 'recording' // l'utente sta parlando
  | 'processing' // l'assistente sta pensando o usando strumenti
  | 'speaking' // l'assistente sta parlando
  | 'error'
  | 'disconnected'; // sessione terminata (vedi endReason)

export interface VoiceTranscript {
  role: 'user' | 'assistant';
  content: string;
  item_id?: string | null;
}

export interface ActiveTool {
  id: string;
  name: string;
  label: string;
  args: string;
  status: 'running' | 'complete';
  output?: string;
}

export interface UseVoiceChatOptions {
  /** Microfono aperto anche mentre l'assistente parla (serve una buona AEC). */
  fullDuplex?: boolean;
  /** Per i test: motore audio alternativo. */
  createAudioEngine?: () => VoiceAudioEngine;
}

const MAX_TRANSCRIPTS = 50;
const MAX_TOOLS = 8;

// Tool MCP che modificano i dati sul server: dopo il loro esito si sincronizza
// la cache locale, così lista task e calendario mostrano subito le modifiche.
const DATA_CHANGING_TOOLS = new Set([
  'add_task',
  'add_multiple_tasks',
  'update_task',
  'complete_task',
  'delete_task',
  'create_category',
  'update_category',
  'delete_category',
  'create_note',
  'update_note',
  'delete_note',
]);
const SYNC_DELAY_MS = 1500;

function syncAfterVoiceTools(): void {
  SyncManager.getInstance()
    .startSync()
    .catch(err => console.warn('[VoiceChat] sincronizzazione dopo i tool fallita', err));
}

const STATE_MAP: Record<VoiceSessionState, VoiceChatState> = {
  idle: 'idle',
  connecting: 'connecting',
  authenticating: 'authenticating',
  setting_up: 'setting_up',
  listening: 'ready',
  user_speaking: 'recording',
  thinking: 'processing',
  speaking: 'speaking',
  ended: 'disconnected',
};

export function voiceSocketUrl(baseUrl: string = API_BASE_URL): string {
  return `${baseUrl.replace(/\/+$/, '').replace(/^http/, 'ws')}${VOICE_WS_PATH}`;
}

export function useVoiceChat(options: UseVoiceChatOptions = {}) {
  const [state, setState] = useState<VoiceChatState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [endReason, setEndReason] = useState<VoiceEndReason | null>(null);
  const [hasPermissions, setHasPermissions] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [isVoiceQuotaExceeded, setIsVoiceQuotaExceeded] = useState(false);
  const [isVoiceMonthlyLimitReached, setIsVoiceMonthlyLimitReached] = useState(false);
  const [transcripts, setTranscripts] = useState<VoiceTranscript[]>([]);
  const [liveAssistantText, setLiveAssistantText] = useState('');
  const [activeTools, setActiveTools] = useState<ActiveTool[]>([]);
  const [micLevel, setMicLevel] = useState(0);
  const [toolsAvailable, setToolsAvailable] = useState(true);

  const sessionRef = useRef<VoiceSession | null>(null);
  const mountedRef = useRef(true);
  const liveItemRef = useRef<string | null>(null);
  const micLevelRef = useRef(0);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  });

  const safe = useCallback(<T,>(setter: (value: T) => void) => (value: T) => {
    if (mountedRef.current) setter(value);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    hasMicrophonePermission().then(granted => {
      if (mountedRef.current) setHasPermissions(granted);
    });
    return () => {
      mountedRef.current = false;
      const session = sessionRef.current;
      sessionRef.current = null;
      void session?.stop();
      if (syncTimerRef.current) {
        clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
        syncAfterVoiceTools();
      }
    };
  }, []);

  const scheduleSync = useCallback(() => {
    if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    syncTimerRef.current = setTimeout(() => {
      syncTimerRef.current = null;
      syncAfterVoiceTools();
    }, SYNC_DELAY_MS);
  }, []);

  const requestPermissions = useCallback(async (): Promise<boolean> => {
    const granted = await requestMicrophonePermission();
    if (mountedRef.current) setHasPermissions(granted);
    return granted;
  }, []);

  const connect = useCallback(async (): Promise<boolean> => {
    if (sessionRef.current) return true;

    setError(null);
    setWarning(null);
    setEndReason(null);
    setIsVoiceQuotaExceeded(false);
    setIsVoiceMonthlyLimitReached(false);
    setTranscripts([]);
    setLiveAssistantText('');
    setActiveTools([]);
    setIsMuted(false);
    liveItemRef.current = null;

    const audio = optionsRef.current.createAudioEngine?.() ?? new NativeVoiceAudioEngine();
    const session = new VoiceSession({
      url: voiceSocketUrl(),
      getToken: getValidToken,
      audio,
      fullDuplex: optionsRef.current.fullDuplex ?? false,
      events: {
        onStateChange: next => {
          if (!mountedRef.current || sessionRef.current !== session) return;
          if (next !== 'ended') setState(STATE_MAP[next]);
          if (next === 'user_speaking') {
            // nuova domanda: la didascalia della risposta precedente non serve più
            liveItemRef.current = null;
            setLiveAssistantText('');
          }
        },
        onReady: info => {
          trackVoiceChatStarted();
          safe(setToolsAvailable)(info.toolsAvailable);
          if (!info.toolsAvailable) {
            safe(setWarning)('Task e calendario non sono raggiungibili: posso solo conversare.');
          }
        },
        onTranscript: entry => {
          if (!mountedRef.current) return;
          setTranscripts(prev => {
            const next = [...prev, { role: entry.role, content: entry.content, item_id: entry.itemId }];
            return next.length > MAX_TRANSCRIPTS ? next.slice(-MAX_TRANSCRIPTS) : next;
          });
          if (entry.role === 'assistant') {
            liveItemRef.current = entry.itemId ?? null;
            setLiveAssistantText(entry.content);
          }
        },
        onAssistantDelta: (itemId, delta) => {
          if (!mountedRef.current) return;
          if (itemId !== liveItemRef.current) {
            liveItemRef.current = itemId;
            setLiveAssistantText(delta);
          } else {
            setLiveAssistantText(prev => prev + delta);
          }
        },
        onToolStart: tool => {
          if (!mountedRef.current) return;
          setActiveTools(prev => {
            const next: ActiveTool[] = [
              ...prev.filter(t => t.id !== tool.callId),
              { id: tool.callId, name: tool.name, label: toolLabel(tool.name), args: tool.args ?? '{}', status: 'running' },
            ];
            return next.slice(-MAX_TOOLS);
          });
        },
        onToolEnd: tool => {
          if (DATA_CHANGING_TOOLS.has(tool.name)) scheduleSync();
          if (!mountedRef.current) return;
          setActiveTools(prev =>
            prev.map(t => (t.id === tool.callId ? { ...t, status: 'complete', output: tool.output } : t))
          );
        },
        onWarning: message => {
          console.log('[VoiceChat] avviso:', message);
        },
        onError: message => {
          trackVoiceChatError(message);
          safe(setError)(message);
        },
        onSpeechStopped: () => markVoiceSpeechStopped(),
        onFirstAudio: () => trackVoiceResponseTime(),
        onMicLevel: level => {
          // aggiorna lo stato solo per variazioni visibili
          if (Math.abs(level - micLevelRef.current) < 0.04) return;
          micLevelRef.current = level;
          safe(setMicLevel)(level);
        },
        onEnded: reason => {
          if (sessionRef.current === session) sessionRef.current = null;
          trackVoiceChatEnded();
          if (!mountedRef.current) return;
          setMicLevel(0);
          setEndReason(reason);
          if (reason === 'no_voice_plan') setIsVoiceQuotaExceeded(true);
          if (reason === 'quota_exceeded') setIsVoiceMonthlyLimitReached(true);
          if (reason === 'client') {
            setState('idle');
          } else if (reason === 'microphone_unavailable' || reason === 'server_error' || reason === 'auth_failed') {
            setError(prev => prev ?? describeEndReason(reason));
            setState('error');
          } else {
            setState('disconnected');
          }
        },
      },
    });

    sessionRef.current = session;
    setState('connecting');
    try {
      await session.start();
      return true;
    } catch (err) {
      console.warn('[VoiceChat] avvio fallito', err);
      if (sessionRef.current === session) sessionRef.current = null;
      if (mountedRef.current) {
        setError('Impossibile avviare la chat vocale.');
        setState('error');
      }
      return false;
    }
  }, [safe, scheduleSync]);

  const disconnect = useCallback(async (): Promise<void> => {
    const session = sessionRef.current;
    sessionRef.current = null;
    if (session) {
      await session.stop();
    }
    if (mountedRef.current) {
      setState('idle');
      setMicLevel(0);
    }
  }, []);

  const interrupt = useCallback((): boolean => {
    return sessionRef.current?.interrupt() ?? false;
  }, []);

  const sendTextMessage = useCallback((content: string): boolean => {
    return sessionRef.current?.sendText(content) ?? false;
  }, []);

  const mute = useCallback(() => {
    sessionRef.current?.setMuted(true);
    setIsMuted(true);
  }, []);

  const unmute = useCallback(() => {
    sessionRef.current?.setMuted(false);
    setIsMuted(false);
  }, []);

  const isConnected = state === 'ready' || state === 'recording' || state === 'processing' || state === 'speaking';

  return {
    state,
    error,
    warning,
    endReason,
    endMessage: endReason ? describeEndReason(endReason) : null,
    hasPermissions,
    isMuted,
    isVoiceQuotaExceeded,
    isVoiceMonthlyLimitReached,
    transcripts,
    liveAssistantText,
    activeTools,
    micLevel,
    toolsAvailable,

    isConnected,
    isRecording: state === 'recording',
    isProcessing: state === 'processing',
    isSpeaking: state === 'speaking',
    canInterrupt: state === 'speaking' || state === 'processing',

    connect,
    disconnect,
    cleanup: disconnect,
    interrupt,
    sendTextMessage,
    requestPermissions,
    mute,
    unmute,
  };
}
