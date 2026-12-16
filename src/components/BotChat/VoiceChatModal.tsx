import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { StatusBar } from 'expo-status-bar';
import { useNavigation, type NavigationProp } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { useVoiceChat } from '../../hooks/useVoiceChat';
import type { RootStackParamList } from '../../types';
import VoiceCalendar from './VoiceCalendar';
import SyncManager from '../../services/SyncManager';

export interface VoiceChatModalProps {
  visible: boolean;
  onClose: () => void;
}

const VoiceChatModal: React.FC<VoiceChatModalProps> = ({ visible, onClose }) => {
  const { t } = useTranslation();
  const navigation = useNavigation<NavigationProp<RootStackParamList>>();
  const {
    state, problem, transcripts, activeTools, isMuted, isConnected,
    isVoiceQuotaExceeded, isVoiceMonthlyLimitReached, connect, disconnect, toggleMute,
  } = useVoiceChat();
  const [showCalendar, setShowCalendar] = useState(false);
  const scroll = useRef<ScrollView>(null);
  const lastSynced = useRef<typeof activeTools[number] | null>(null);
  const isLimited = isVoiceQuotaExceeded || isVoiceMonthlyLimitReached;
  const isConnecting = ['idle', 'connecting', 'authenticating', 'setting_up'].includes(state);
  const canRetry = !isLimited && (state === 'error' || state === 'disconnected');
  const activeTool = activeTools.find(tool => tool.status === 'running');

  useEffect(() => {
    if (visible) {
      setShowCalendar(false);
      connect();
    } else {
      disconnect();
    }
  }, [visible, connect, disconnect]);

  useEffect(() => {
    const latestChange = activeTools.slice().reverse().find(tool => tool.status === 'complete'
      && /^(add|update|complete|create|delete)_/.test(tool.name));
    if (latestChange && latestChange !== lastSynced.current) {
      lastSynced.current = latestChange;
      void SyncManager.getInstance().startSync();
    }
  }, [activeTools]);

  const close = () => {
    disconnect();
    onClose();
  };
  const stateLabel = t(`voiceSession.states.${isMuted && state === 'ready' ? 'muted' : state}`);
  const errorLabel = isVoiceQuotaExceeded ? t('planUsage.voiceQuotaExceeded')
    : isVoiceMonthlyLimitReached ? t('planUsage.voiceMonthlyLimitExceeded')
    : problem ? t(`voiceSession.errors.${problem}`) : null;

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={close}>
      <SafeAreaView style={styles.screen}>
        <StatusBar style="dark" />
        <View style={styles.header}>
          <Text accessibilityRole="header" style={styles.title}>{t('voiceSession.title')}</Text>
          <Pressable onPress={close} style={styles.iconButton} accessibilityRole="button"
            accessibilityLabel={t('voiceSession.close')}>
            <Ionicons name="close" size={24} color="#17171c" />
          </Pressable>
        </View>

        <View style={styles.statusPanel}>
          <View style={[styles.statusIcon, isConnected && styles.statusActive]}>
            {isConnecting ? <ActivityIndicator color="#34344c" /> : (
              <Ionicons name={state === 'speaking' ? 'volume-high-outline' : isMuted ? 'mic-off-outline' : 'mic-outline'}
                size={22} color={isConnected ? '#fff' : '#34344c'} />
            )}
          </View>
          <View style={styles.statusText}>
            <Text accessibilityLiveRegion="polite" style={styles.statusLabel}>{stateLabel}</Text>
            {activeTool && !problem && <Text style={styles.hint}>{t('voiceSession.working')}</Text>}
            {errorLabel && <Text accessibilityRole="alert" style={styles.error}>{errorLabel}</Text>}
          </View>
        </View>

        {showCalendar ? <VoiceCalendar /> : (
          <ScrollView ref={scroll} style={styles.body} contentContainerStyle={styles.messages}
            onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: true })}>
            {transcripts.length === 0 && <Text style={styles.hint}>{t('voiceSession.empty')}</Text>}
            {transcripts.map((message, index) => (
              <View key={`${message.role}-${message.id ?? index}`}
                style={[styles.bubble, message.role === 'user' && styles.userBubble]}>
                <Text style={styles.author}>{t(`voiceSession.roles.${message.role}`)}</Text>
                <Text selectable style={styles.message}>{message.content}</Text>
              </View>
            ))}
          </ScrollView>
        )}

        <View style={styles.controls}>
          <Pressable style={styles.iconButton} onPress={() => setShowCalendar(value => !value)}
            accessibilityRole="button" accessibilityLabel={t(showCalendar ? 'voiceSession.transcript' : 'voiceSession.calendar')}>
            <Ionicons name={showCalendar ? 'chatbubbles-outline' : 'calendar-outline'} size={22} color="#17171c" />
          </Pressable>
          {isLimited ? (
            <Pressable style={styles.primary} accessibilityRole="button" onPress={() => {
              close();
              navigation.navigate('SubscriptionPlans');
            }}><Text style={styles.primaryLabel}>{t('planUsage.goToPlan')}</Text></Pressable>
          ) : canRetry ? (
            <Pressable style={styles.primary} accessibilityRole="button" onPress={connect}>
              <Text style={styles.primaryLabel}>{t('voiceSession.retry')}</Text>
            </Pressable>
          ) : (
            <Pressable disabled={!isConnected} onPress={toggleMute} accessibilityRole="button"
              accessibilityState={{ disabled: !isConnected }}
              style={[styles.primary, (!isConnected || isMuted) && styles.secondary]}
              accessibilityLabel={t(isMuted ? 'voiceSession.unmute' : 'voiceSession.mute')}>
              <Ionicons name={isMuted ? 'mic-off' : 'mic'} size={23}
                color={!isConnected || isMuted ? '#34344c' : '#fff'} />
            </Pressable>
          )}
          <View style={styles.spacer} />
        </View>
      </SafeAreaView>
    </Modal>
  );
};

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 20 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 12 },
  title: { fontWeight: '700', fontSize: 23, color: '#17171c' },
  iconButton: { width: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center', borderRadius: 24, backgroundColor: '#f1f2f6' },
  statusPanel: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderRadius: 20, backgroundColor: '#f1f2f6' },
  statusIcon: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center', borderRadius: 20, backgroundColor: '#e2e4ee' },
  statusActive: { backgroundColor: '#34344c' },
  statusText: { flex: 1, gap: 3 },
  statusLabel: { fontSize: 16, color: '#17171c', fontWeight: '600' },
  hint: { color: '#545665', lineHeight: 21 },
  error: { color: '#9b233a', lineHeight: 21 },
  body: { flex: 1 },
  messages: { paddingTop: 16, paddingBottom: 12, gap: 12 },
  bubble: { backgroundColor: '#f1f2f6', alignSelf: 'flex-start', maxWidth: '88%', borderRadius: 16, padding: 12, gap: 3 },
  userBubble: { backgroundColor: '#e7eaf9', alignSelf: 'flex-end' },
  author: { fontSize: 12, fontWeight: '700', color: '#45465d' },
  message: { fontSize: 16, lineHeight: 23, color: '#17171c' },
  controls: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 12, gap: 12 },
  primary: { minHeight: 56, minWidth: 56, borderRadius: 28, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 20, backgroundColor: '#27283e' },
  secondary: { backgroundColor: '#e2e4ee' },
  primaryLabel: { color: '#fff', fontWeight: '700' },
  spacer: { width: 48 },
});

export default VoiceChatModal;
