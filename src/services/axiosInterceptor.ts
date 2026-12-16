import type { AxiosError, InternalAxiosRequestConfig } from 'axios';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { STORAGE_KEYS, API_ENDPOINTS } from '../constants/authConstants';
import { refreshToken } from './authService';
import axios from './axiosInstance';

type RetryConfig = InternalAxiosRequestConfig & { _retry?: boolean };
const AUTH_FREE = new Set([
  '/auth/login', '/auth/register', '/auth/refresh', '/auth/login/google',
  '/auth/google', '/auth/check-availability', '/email/send-verification', '/email/verification-status',
]);
const pathOf = (url?: string) => `/${(url || '').split('?')[0].replace(/^\/+|\/+$/g, '')}`;
const bearer = (token: string) => `Bearer ${token.replace(/^Bearer\s+/i, '')}`;

axios.interceptors.request.use(async config => {
  if (AUTH_FREE.has(pathOf(config.url))) {
    config.headers.delete('Authorization');
  } else if (!config.headers.has('Authorization')) {
    const token = await AsyncStorage.getItem(STORAGE_KEYS.BEARER_TOKEN);
    if (token) config.headers.set('Authorization', bearer(token));
  }
  return config;
});

axios.interceptors.response.use(response => {
  const path = pathOf(response.config.url);
  if (path === '/auth/login' || path === '/auth/login/google' || path === '/auth/google') {
    const { bearer_token, bearerToken, access_token, token } = response.data || {};
    const value = bearer_token ?? bearerToken ?? access_token ?? token;
    if (typeof value === 'string' && value) {
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const config = { headers: { Authorization: bearer(value) }, _retry: true };
      void axios.post(API_ENDPOINTS.TIMEZONE, { timezone }, config).catch(() => {});
    }
  }
  return response;
}, async (error: AxiosError) => {
  const config: RetryConfig | undefined = error.config;
  if (error.response?.status !== 401 || !config || config._retry
      || AUTH_FREE.has(pathOf(config.url)) || !config.headers.has('Authorization')) {
    throw error;
  }
  config._retry = true;
  const usedToken = config.headers.get('Authorization');
  const persistedToken = await AsyncStorage.getItem(STORAGE_KEYS.BEARER_TOKEN);
  // A newer token can belong to a different account. Never replay an old
  // account's request under the new identity, especially mutation requests.
  if (!persistedToken || usedToken !== bearer(persistedToken)) throw error;
  const refreshed = await refreshToken();
  if (!refreshed.success || !refreshed.bearerToken) throw error;
  config.headers.set('Authorization', bearer(refreshed.bearerToken));
  return axios(config);
});

export default axios;
