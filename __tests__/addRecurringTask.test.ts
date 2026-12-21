import AsyncStorage from '@react-native-async-storage/async-storage';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
// API dei task normali (POST /tasks) e dei ricorrenti (POST /tasks/recurring/)
jest.mock('../src/services/axiosInterceptor', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));
jest.mock('../src/services/axiosInstance', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));
jest.mock('../src/services/authService', () => ({
  checkAndRefreshAuth: async () => ({ isAuthenticated: true }),
}));
const mockCache = {
  getCachedCategories: jest.fn(async () => [{ category_id: 7, name: 'Lavoro' }]),
  getCachedTasks: jest.fn(async () => []),
  updateTaskInCache: jest.fn(),
};
jest.mock('../src/services/TaskCacheService', () => ({
  __esModule: true,
  default: { getInstance: () => mockCache },
}));
const mockTimezone = jest.fn(() => 'Europe/Rome' as string | null);
jest.mock('../src/utils/deviceTimezone', () => ({ getDeviceTimezone: () => mockTimezone() }));
jest.mock('../src/services/SyncManager', () => ({
  __esModule: true,
  default: { getInstance: () => ({ saveOfflineChange: jest.fn(), addSyncOperation: jest.fn() }) },
}));

import tasksApi from '../src/services/axiosInterceptor';
import recurringApi from '../src/services/axiosInstance';
import { addTask } from '../src/services/taskService';
import { buildRecurringTaskPayload, recurringTaskService } from '../src/services/recurringTaskService';
import eventEmitter, { EVENTS } from '../src/utils/eventEmitter';

const tasksPost = (tasksApi as unknown as { post: jest.Mock }).post;
const recurringPost = (recurringApi as unknown as { post: jest.Mock }).post;

describe('recurring task creation', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
  });

  it('builds the recurring payload from the form fields', () => {
    expect(
      buildRecurringTaskPayload({
        title: 'Report',
        description: '',
        dueDate: '2030-01-31T09:00:00.000Z',
        priority: 'Bassa',
        categoryId: 3,
        recurrence: { pattern: 'monthly', interval: 2, day_of_month: 20, end_type: 'after_count', end_count: 6 },
      })
    ).toEqual({
      title: 'Report',
      description: null,
      start_time: '2030-01-31T09:00:00.000Z',
      priority: 'Bassa',
      category_id: 3,
      recurrence_pattern: 'monthly',
      interval: 2,
      days_of_week: undefined,
      day_of_month: 20,
      end_type: 'after_count',
      end_date: null,
      end_count: 6,
    });
  });

  it('sends a recurring task to the recurring API instead of POST /tasks', async () => {
    recurringPost.mockResolvedValue({ data: { id: 42, title: 'Palestra', category_id: 7 } });
    const changed = jest.fn();
    eventEmitter.on(EVENTS.RECURRING_TASKS_CHANGED, changed);

    const result: any = await addTask({
      title: 'Palestra',
      status: 'In sospeso',
      category_name: 'Lavoro',
      end_time: '2030-03-04T18:00:00.000Z',
      priority: 2 as any,
      is_recurring: true,
      recurrence_pattern: 'weekly',
      recurrence_interval: 1,
      recurrence_days_of_week: [1, 3],
      recurrence_end_type: 'never',
    });
    eventEmitter.off(EVENTS.RECURRING_TASKS_CHANGED, changed);

    expect(recurringPost).toHaveBeenCalledWith('/tasks/recurring/', {
      title: 'Palestra',
      description: null,
      start_time: '2030-03-04T18:00:00.000Z',
      priority: 'Media',
      category_id: 7,
      recurrence_pattern: 'weekly',
      interval: 1,
      days_of_week: [1, 3],
      end_type: 'never',
      end_date: null,
      end_count: null,
      timezone: 'Europe/Rome',
    });
    expect(tasksPost).not.toHaveBeenCalled();
    expect(mockCache.updateTaskInCache).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(1);
    // L'id è di un'altra tabella: niente id/task_id che sembrino quelli di un task
    expect(result).toMatchObject({ recurring_task_id: 42, is_recurring: true, title: 'Palestra' });
    expect(result.id).toBeUndefined();
    expect(result.task_id).toBeUndefined();
  });

  it('sends the day of month only for monthly tasks', () => {
    const payload = (pattern: string) =>
      buildRecurringTaskPayload({
        title: 'Affitto',
        dueDate: '2030-01-08T09:00:00.000Z',
        recurrence: { pattern, interval: 1, day_of_month: 27, days_of_week: [1] },
      });

    expect(payload('monthly')).toMatchObject({ recurrence_pattern: 'monthly', day_of_month: 27 });
    expect(payload('weekly')).not.toHaveProperty('day_of_month');
    expect(payload('daily')).not.toHaveProperty('day_of_month');
  });

  it('creates a monthly task on the chosen day, without a timezone when the device gives none', async () => {
    mockTimezone.mockReturnValueOnce(null);
    recurringPost.mockResolvedValue({ data: { id: 43, title: 'Affitto' } });

    await addTask({
      title: 'Affitto',
      status: 'In sospeso',
      category_id: 7,
      end_time: '2030-01-08T09:00:00.000Z',
      is_recurring: true,
      recurrence_pattern: 'monthly',
      recurrence_day_of_month: 27,
    });

    const body = recurringPost.mock.calls[0][1];
    expect(body).toMatchObject({ recurrence_pattern: 'monthly', day_of_month: 27, category_id: 7 });
    expect(body).not.toHaveProperty('timezone');
  });

  it('retries without the device timezone when the server does not know it', async () => {
    mockTimezone.mockReturnValueOnce('GMT+05:30');
    recurringPost
      .mockRejectedValueOnce({
        response: { status: 422, data: { detail: [{ loc: ['body', 'timezone'], msg: 'Value error' }] } },
      })
      .mockResolvedValueOnce({ data: { id: 44, title: 'Yoga' } });

    const created = await recurringTaskService.createRecurringTask(
      buildRecurringTaskPayload({ title: 'Yoga', recurrence: { pattern: 'daily' } })
    );

    expect(created.id).toBe(44);
    expect(recurringPost).toHaveBeenCalledTimes(2);
    expect(recurringPost.mock.calls[0][1]).toMatchObject({ timezone: 'GMT+05:30' });
    expect(recurringPost.mock.calls[1][1]).not.toHaveProperty('timezone');
  });

  it('does not retry other validation errors', async () => {
    const rejection = {
      response: { status: 422, data: { detail: [{ loc: ['body', 'days_of_week'], msg: 'Value error' }] } },
    };
    recurringPost.mockRejectedValueOnce(rejection);

    await expect(
      recurringTaskService.createRecurringTask(
        buildRecurringTaskPayload({ title: 'Yoga', recurrence: { pattern: 'daily' } })
      )
    ).rejects.toBe(rejection);
    expect(recurringPost).toHaveBeenCalledTimes(1);
  });

  it('reports an invalid recurrence to the caller without creating anything', async () => {
    await expect(
      addTask({
        title: 'Senza giorni',
        status: 'In sospeso',
        category_id: 7,
        is_recurring: true,
        recurrence_pattern: 'weekly',
      })
    ).rejects.toThrow('days_of_week');
    expect(recurringPost).not.toHaveBeenCalled();
    expect(tasksPost).not.toHaveBeenCalled();
  });
});
