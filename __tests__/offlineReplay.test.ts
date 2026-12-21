import AsyncStorage from '@react-native-async-storage/async-storage';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('../src/services/analyticsService', () => ({
  trackOfflineOperation: jest.fn(),
  trackOfflineSyncCompleted: jest.fn(),
}));
jest.mock('../src/services/axiosInstance', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
}));
jest.mock('../src/services/NetworkService', () => ({
  __esModule: true,
  default: {
    getInstance: () => ({
      getNetworkState: async () => ({ isConnected: true, isInternetReachable: true }),
      addNetworkListener: () => () => {},
      cleanup: () => {},
    }),
  },
}));
jest.mock('../src/services/StorageManager', () => ({
  __esModule: true,
  default: { getInstance: () => ({}) },
}));
jest.mock('../src/services/taskService', () => ({}));
jest.mock('../src/utils/deviceTimezone', () => ({ getDeviceTimezone: () => 'Europe/Rome' }));

import axios from '../src/services/axiosInstance';
import SyncManager from '../src/services/SyncManager';
import TaskCacheService, { CACHE_KEYS } from '../src/services/TaskCacheService';

const mockedAxios = axios as unknown as Record<'post' | 'put' | 'delete', jest.Mock>;

describe('SyncManager offline replay', () => {
  afterAll(() => {
    SyncManager.getInstance().cleanup();
  });

  beforeEach(async () => {
    await AsyncStorage.clear();
    jest.clearAllMocks();
  });

  it('replays changes in order, maps temp ids, drops rejected changes and keeps unsent ones', async () => {
    const cache = {
      tasks: [
        { id: 'temp_1', task_id: 'temp_1', title: 'A', status: 'In sospeso', category_id: 1, category_name: 'Generale' },
        { id: 'temp_2', task_id: 'temp_2', title: 'B', status: 'In sospeso', category_id: 1, category_name: 'Generale' },
      ],
      categories: [{ category_id: 1, name: 'Generale' }],
      lastSync: Date.now(),
      version: 1,
    };
    await AsyncStorage.setItem(CACHE_KEYS.TASKS_CACHE, JSON.stringify(cache));
    const changes = [
      { id: 'c1', type: 'CREATE', entityType: 'TASK', timestamp: 1, data: { title: 'A', status: 'In sospeso', category_id: 1, tempId: 'temp_1' } },
      { id: 'c2', type: 'UPDATE', entityType: 'TASK', timestamp: 2, data: { id: 'temp_1', task_id: 'temp_1', status: 'Completato' } },
      { id: 'c3', type: 'DELETE', entityType: 'TASK', timestamp: 3, data: { id: 99, task_id: 99 } },
      { id: 'c4', type: 'UPDATE', entityType: 'TASK', timestamp: 4, data: { id: 50, task_id: 50, status: 'Completato' } },
      { id: 'c5', type: 'CREATE', entityType: 'TASK', timestamp: 5, data: { title: 'B', status: 'In sospeso', category_id: 1, tempId: 'temp_2' } },
    ];
    await AsyncStorage.setItem(CACHE_KEYS.OFFLINE_CHANGES, JSON.stringify(changes));

    mockedAxios.post
      .mockResolvedValueOnce({ data: { task_id: 101, status_code: 201 } })
      .mockRejectedValueOnce(new Error('Network Error'));
    mockedAxios.put.mockImplementation(async (url: string) => {
      if (url === '/tasks/50') {
        throw Object.assign(new Error('Not found'), { response: { status: 404 } });
      }
      return { data: { message: 'ok' } };
    });
    mockedAxios.delete.mockRejectedValue(Object.assign(new Error('Not found'), { response: { status: 404 } }));

    await SyncManager.getInstance().flushOfflineChanges();

    // La CREATE viene inviata senza tempId e l'UPDATE usa l'ID reale del server
    expect(mockedAxios.post.mock.calls[0]).toEqual(['/tasks', { title: 'A', status: 'In sospeso', category_id: 1 }]);
    expect(mockedAxios.put).toHaveBeenCalledWith('/tasks/101', { status: 'Completato' });
    expect(mockedAxios.delete).toHaveBeenCalledWith('/tasks/99');

    // Resta in coda solo la CREATE non inviata (errore di rete)
    const remaining = await TaskCacheService.getInstance().getOfflineChanges();
    expect(remaining.map(c => c.id)).toEqual(['c5']);

    // In cache il task temporaneo è stato sostituito da quello reale
    const tasks = await TaskCacheService.getInstance().getCachedTasks();
    const ids = tasks.map(t => String(t.id)).sort();
    expect(ids).toEqual(['101', 'temp_2']);
    expect(tasks.find(t => t.id === 101)?.title).toBe('A');
  });

  it('replays a queued recurring CREATE through the recurring API', async () => {
    const cache = {
      tasks: [
        { id: 'temp_r', task_id: 'temp_r', title: 'Palestra', status: 'In sospeso', category_id: 1, category_name: 'Generale' },
      ],
      categories: [{ category_id: 1, name: 'Generale' }],
      lastSync: Date.now(),
      version: 1,
    };
    await AsyncStorage.setItem(CACHE_KEYS.TASKS_CACHE, JSON.stringify(cache));
    // Formato delle versioni precedenti dell'app: ricorrenza annidata, per POST /tasks
    const changes = [
      {
        id: 'r1', type: 'CREATE', entityType: 'TASK', timestamp: 1,
        data: {
          title: 'Palestra', description: '', status: 'In sospeso', priority: 'Alta',
          end_time: '2030-03-04T18:00:00.000Z', category_name: 'Generale', tempId: 'temp_r',
          is_recurring: true,
          recurrence: { pattern: 'weekly', interval: 1, end_type: 'never', days_of_week: [1, 3] },
        },
      },
      {
        id: 'r3', type: 'CREATE', entityType: 'TASK', timestamp: 3,
        data: {
          title: 'Affitto', end_time: '2030-03-04T09:00:00.000Z', category_id: 1,
          is_recurring: true, recurrence_pattern: 'monthly', recurrence_day_of_month: 27,
        },
      },
      {
        id: 'r2', type: 'CREATE', entityType: 'TASK', timestamp: 2,
        data: { title: 'Senza giorni', is_recurring: true, recurrence: { pattern: 'weekly', interval: 1 } },
      },
    ];
    await AsyncStorage.setItem(CACHE_KEYS.OFFLINE_CHANGES, JSON.stringify(changes));
    mockedAxios.post.mockResolvedValue({ data: { id: 5, title: 'Palestra' } });

    await SyncManager.getInstance().flushOfflineChanges();

    expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    expect(mockedAxios.post).toHaveBeenNthCalledWith(1, '/tasks/recurring/', {
      title: 'Palestra',
      description: null,
      start_time: '2030-03-04T18:00:00.000Z',
      priority: 'Alta',
      category_id: 1,
      recurrence_pattern: 'weekly',
      interval: 1,
      days_of_week: [1, 3],
      end_type: 'never',
      end_date: null,
      end_count: null,
      timezone: 'Europe/Rome',
    });
    // Formato con i campi recurrence_* (Task di taskService): il giorno del mese arriva al server
    expect(mockedAxios.post.mock.calls[1][1]).toMatchObject({
      title: 'Affitto', recurrence_pattern: 'monthly', day_of_month: 27, timezone: 'Europe/Rome',
    });
    // Coda vuota (la seconda, non valida, è scartata) e niente task temporaneo
    expect(await TaskCacheService.getInstance().getOfflineChanges()).toEqual([]);
    expect(await TaskCacheService.getInstance().getCachedTasks()).toEqual([]);
  });

  it('keeps temp tasks with a pending CREATE when saving a server snapshot', async () => {
    const cacheService = TaskCacheService.getInstance();
    await cacheService.saveTasks([{ id: 'temp_9', task_id: 'temp_9', title: 'Offline', status: 'In sospeso', category_id: 1 } as any], []);
    await cacheService.saveOfflineChange({ id: 'c9', type: 'CREATE', entityType: 'TASK', timestamp: 1, data: { title: 'Offline', tempId: 'temp_9' } });

    const saved = await cacheService.saveServerSnapshot([{ id: 7, task_id: 7, title: 'Server', status: 'In sospeso', category_id: 1 } as any], []);
    expect(saved.map(t => String(t.id)).sort()).toEqual(['7', 'temp_9']);

    // Eliminare il task temporaneo annulla la CREATE in coda
    expect(await cacheService.removePendingChangesForTask('temp_9')).toBe(true);
    expect(await cacheService.getOfflineChanges()).toEqual([]);
  });
});
