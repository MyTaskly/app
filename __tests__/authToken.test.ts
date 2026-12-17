import AsyncStorage from '@react-native-async-storage/async-storage';
import dayjs from 'dayjs';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('../src/services/axiosInstance', () => ({
  __esModule: true,
  default: { defaults: {}, post: jest.fn(), get: jest.fn() },
}));
jest.mock('../src/services/TaskCacheService', () => ({
  __esModule: true,
  default: { getInstance: () => ({ clearCache: jest.fn(async () => undefined) }) },
}));

import axios from '../src/services/axiosInstance';
import { getValidToken } from '../src/services/authService';
import { STORAGE_KEYS, API_ENDPOINTS } from '../src/constants/authConstants';

const post = (axios as unknown as { post: jest.Mock }).post;

// Sessione con un token da 30 minuti emesso `ageSeconds` secondi fa
async function storeSession(ageSeconds: number) {
  await AsyncStorage.multiSet([
    [STORAGE_KEYS.BEARER_TOKEN, 'old-token'],
    [STORAGE_KEYS.REFRESH_TOKEN, 'refresh-1'],
    [STORAGE_KEYS.LOGIN_TIME, dayjs().subtract(ageSeconds, 'second').format()],
    [STORAGE_KEYS.BEARER_DURATION, '1800'],
    [STORAGE_KEYS.REFRESH_DURATION, '1209600'],
  ]);
}

const refreshResponse = {
  data: {
    bearer_token: 'new-token',
    refresh_token: 'refresh-2',
    bearerDuration: 1800,
    refreshDuration: 1209600,
  },
};

describe('getValidToken', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    post.mockReset();
  });

  it('uses the stored token while it is far from expiry', async () => {
    await storeSession(60);
    await expect(getValidToken()).resolves.toBe('old-token');
    expect(post).not.toHaveBeenCalled();
  });

  it('refreshes a token that expires within a minute', async () => {
    await storeSession(1800 - 30);
    post.mockResolvedValue(refreshResponse);

    await expect(getValidToken()).resolves.toBe('new-token');
    expect(post).toHaveBeenCalledWith(
      API_ENDPOINTS.REFRESH,
      { refresh_token: 'refresh-1' },
      expect.anything()
    );
    expect(await AsyncStorage.getItem(STORAGE_KEYS.BEARER_TOKEN)).toBe('new-token');
  });

  it('shares one refresh between concurrent callers', async () => {
    await storeSession(1800 + 10); // già scaduto
    let resolveRefresh!: (value: typeof refreshResponse) => void;
    post.mockReturnValue(new Promise((resolve) => (resolveRefresh = resolve)));

    const callers = Promise.all([getValidToken(), getValidToken(), getValidToken()]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    resolveRefresh(refreshResponse);

    await expect(callers).resolves.toEqual(['new-token', 'new-token', 'new-token']);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('keeps the current token if the refresh fails for a network error', async () => {
    await storeSession(1800 - 30);
    post.mockRejectedValue(new Error('Network Error'));

    await expect(getValidToken()).resolves.toBe('old-token');
  });

  it('returns null when the server rejects the refresh', async () => {
    await storeSession(1800 - 30);
    post.mockRejectedValue({ response: { status: 401, data: { detail: 'Invalid or expired token' } } });

    await expect(getValidToken()).resolves.toBeNull();
    expect(await AsyncStorage.getItem(STORAGE_KEYS.BEARER_TOKEN)).toBeNull();
  });

  it('returns null without calling the server when nobody is logged in', async () => {
    await expect(getValidToken()).resolves.toBeNull();
    expect(post).not.toHaveBeenCalled();
  });
});
