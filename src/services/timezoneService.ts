import AsyncStorage from '@react-native-async-storage/async-storage';
import axiosInstance from './axiosInstance';
import { API_ENDPOINTS } from '../constants/authConstants';
import { getDeviceTimezone } from '../utils/deviceTimezone';

// Ultimo fuso orario inviato al server da questo dispositivo
export const LAST_SENT_TIMEZONE_KEY = 'last_sent_timezone';

/**
 * Invia al server il fuso orario del dispositivo (POST /notifications/timezone):
 * il server lo usa per notifiche, ricorrenze e contesto dell'assistente.
 *
 * - token: per la risposta del login, quando il token non è ancora salvato.
 * - onlyIfNeverSent: solo se questo dispositivo non l'ha mai inviato. Le versioni
 *   precedenti su Android (JSC, senza Intl) mandavano "UTC" al login; dopo il primo
 *   invio il fuso si aggiorna al login o dalle impostazioni delle notifiche.
 *
 * Senza un fuso affidabile non invia niente. Restituisce true se l'ha inviato.
 */
export async function sendDeviceTimezone(
  options: { token?: string; onlyIfNeverSent?: boolean } = {}
): Promise<boolean> {
  const timezone = getDeviceTimezone();
  if (!timezone) {
    console.warn('[TIMEZONE] Fuso orario del dispositivo non disponibile, non inviato');
    return false;
  }
  if (options.onlyIfNeverSent && (await AsyncStorage.getItem(LAST_SENT_TIMEZONE_KEY))) {
    return false;
  }

  const token = options.token?.replace(/^Bearer /, '');
  await axiosInstance.post(
    API_ENDPOINTS.TIMEZONE,
    { timezone },
    token ? { headers: { Authorization: `Bearer ${token}` } } : undefined
  );
  await AsyncStorage.setItem(LAST_SENT_TIMEZONE_KEY, timezone);
  return true;
}
