import AsyncStorage from '@react-native-async-storage/async-storage';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('expo-localization', () => ({ getCalendars: jest.fn() }));
jest.mock('../src/services/axiosInstance', () => ({
  __esModule: true,
  default: { post: jest.fn() },
}));

import * as Localization from 'expo-localization';
import axios from '../src/services/axiosInstance';
import { getDeviceTimezone } from '../src/utils/deviceTimezone';
import { LAST_SENT_TIMEZONE_KEY, sendDeviceTimezone } from '../src/services/timezoneService';

const getCalendars = Localization.getCalendars as jest.Mock;
const post = (axios as unknown as { post: jest.Mock }).post;
const realIntl = global.Intl;

// Intl come su Android con JSC: assente
const withoutIntl = async (run: () => unknown) => {
  (global as any).Intl = undefined;
  try {
    await run();
  } finally {
    (global as any).Intl = realIntl;
  }
};

describe('device timezone', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
    getCalendars.mockReturnValue([{ timeZone: 'America/New_York' }]);
    post.mockResolvedValue({ data: {} });
  });

  it('reads the system timezone first', () => {
    expect(getDeviceTimezone()).toBe('America/New_York');
  });

  it('falls back to Intl when the system gives none', () => {
    getCalendars.mockReturnValue([{ timeZone: null }]);
    expect(getDeviceTimezone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it('returns null instead of guessing UTC', async () => {
    getCalendars.mockImplementation(() => {
      throw new Error('native module missing');
    });
    await withoutIntl(() => {
      expect(getDeviceTimezone()).toBeNull();
    });
  });

  it('sends the timezone after login with the new token', async () => {
    await expect(sendDeviceTimezone({ token: 'Bearer abc' })).resolves.toBe(true);

    expect(post).toHaveBeenCalledWith(
      '/notifications/timezone',
      { timezone: 'America/New_York' },
      { headers: { Authorization: 'Bearer abc' } }
    );
    expect(await AsyncStorage.getItem(LAST_SENT_TIMEZONE_KEY)).toBe('America/New_York');
  });

  it('sends nothing when the timezone is unknown', async () => {
    getCalendars.mockReturnValue([]);
    await withoutIntl(async () => {
      await expect(sendDeviceTimezone({ token: 'abc' })).resolves.toBe(false);
    });
    expect(post).not.toHaveBeenCalled();
  });

  it('at startup sends it once per device', async () => {
    await expect(sendDeviceTimezone({ onlyIfNeverSent: true })).resolves.toBe(true);
    expect(post).toHaveBeenCalledWith('/notifications/timezone', { timezone: 'America/New_York' }, undefined);

    await expect(sendDeviceTimezone({ onlyIfNeverSent: true })).resolves.toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('keeps it unsent when the server refuses it, so the next start tries again', async () => {
    post.mockRejectedValue(new Error('Network Error'));

    await expect(sendDeviceTimezone({ onlyIfNeverSent: true })).rejects.toThrow('Network Error');
    expect(await AsyncStorage.getItem(LAST_SENT_TIMEZONE_KEY)).toBeNull();
  });
});
