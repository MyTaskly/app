import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { emptyVoiceSnapshot, VoiceConversation } from '../services/voiceConversation';

export function useVoiceChat() {
  const [snapshot, setSnapshot] = useState(emptyVoiceSnapshot);
  const conversation = useRef<VoiceConversation | null>(null);
  const cleanup = useRef(Promise.resolve());

  const dispose = useCallback(() => {
    const current = conversation.current;
    conversation.current = null;
    if (current) {
      cleanup.current = Promise.all([cleanup.current, current.dispose()]).then(() => undefined);
    }
  }, []);

  const disconnect = useCallback(() => {
    dispose();
    setSnapshot(emptyVoiceSnapshot);
  }, [dispose]);

  const connect = useCallback(() => {
    if (conversation.current?.isActive) return;
    dispose();
    const next = new VoiceConversation(view => {
      if (conversation.current === next) setSnapshot(view);
    });
    conversation.current = next;
    setSnapshot({ ...emptyVoiceSnapshot, state: 'connecting' });
    void cleanup.current.then(() => next.start());
  }, [dispose]);

  useEffect(() => {
    const appState = AppState.addEventListener('change', next => {
      if (next === 'background' && conversation.current?.isActive) {
        dispose();
        setSnapshot(prev => ({ ...prev, state: 'disconnected', problem: 'disconnected' }));
      }
    });
    return () => {
      appState.remove();
      dispose();
    };
  }, [dispose]);

  const toggleMute = useCallback(() => conversation.current?.toggleMute(), []);
  const { state, problem } = snapshot;
  return {
    ...snapshot,
    connect,
    disconnect,
    toggleMute,
    isConnected: state === 'ready' || state === 'recording' || state === 'processing' || state === 'speaking',
    isVoiceQuotaExceeded: problem === 'plan',
    isVoiceMonthlyLimitReached: problem === 'monthly_quota',
  };
}
