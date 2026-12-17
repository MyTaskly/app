import AsyncStorage from '@react-native-async-storage/async-storage';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('../src/services/taskService', () => ({}));
jest.mock('../src/utils/eventEmitter', () => ({ emitTaskDeleted: jest.fn() }));

import TaskCacheService, { CACHE_KEYS } from '../src/services/TaskCacheService';

const task = (id: number, title: string) =>
  ({ id, task_id: id, title, status: 'In sospeso', category_id: 1, category_name: 'Generale' }) as any;

// La prossima lettura della cache task si ferma dopo aver letto i dati
// (ormai vecchi) finché il test non chiama release()
function holdNextCacheRead() {
  const realGetItem = AsyncStorage.getItem.bind(AsyncStorage);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  jest.spyOn(AsyncStorage, 'getItem').mockImplementationOnce(async (key: string) => {
    const value = await realGetItem(key);
    await gate;
    return value;
  });
  return () => release();
}

async function storedTitles(): Promise<string[]> {
  const raw = await AsyncStorage.getItem(CACHE_KEYS.TASKS_CACHE);
  return raw ? JSON.parse(raw).tasks.map((t: any) => t.title) : [];
}

describe('TaskCacheService concurrency', () => {
  const cache = TaskCacheService.getInstance();

  beforeEach(async () => {
    await cache.clearCache(); // svuota anche la cache in memoria
    await AsyncStorage.clear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('does not put data read before a concurrent save into the memory cache', async () => {
    await cache.saveTasks([task(1, 'Vecchio')], []);

    const release = holdNextCacheRead();
    const slowRead = cache.getCachedTasks();
    await cache.saveTasks([task(1, 'Nuovo')], []);
    release();
    await slowRead;

    // Prima della correzione la lettura lenta rimetteva in memoria "Vecchio"
    // per 2 secondi
    const tasks = await cache.getCachedTasks();
    expect(tasks.map((t) => t.title)).toEqual(['Nuovo']);
  });

  it('cleans duplicates without overwriting a concurrent save', async () => {
    await AsyncStorage.setItem(
      CACHE_KEYS.TASKS_CACHE,
      JSON.stringify({ tasks: [task(1, 'A'), task(1, 'A bis')], categories: [], lastSync: 1, version: 1 })
    );

    const release = holdNextCacheRead();
    const slowRead = cache.getCachedTasks();
    await cache.saveTasks([task(2, 'B')], []);
    release();
    expect((await slowRead).map((t) => t.title)).toEqual(['A bis']);

    // Prima la pulizia dei duplicati scriveva fuori coda la copia vecchia
    expect(await storedTitles()).toEqual(['B']);
  });

  it('still removes duplicates from storage', async () => {
    await AsyncStorage.setItem(
      CACHE_KEYS.TASKS_CACHE,
      JSON.stringify({ tasks: [task(1, 'A'), task(1, 'A bis'), task(2, 'B')], categories: [], lastSync: 1, version: 1 })
    );

    const tasks = await cache.getCachedTasks();
    expect(tasks.map((t) => t.title)).toEqual(['A bis', 'B']);
    expect(await storedTitles()).toEqual(['A bis', 'B']);
  });

  it('returns a copy, so callers cannot change the memory cache', async () => {
    await cache.saveTasks([task(1, 'A')], []);
    const first = await cache.getCachedTasks();
    first.push(task(2, 'Intruso'));
    const second = await cache.getCachedTasks();
    expect(second.map((t) => t.title)).toEqual(['A']);
  });

  it('clears the cache only after a save already in progress', async () => {
    const release = holdNextCacheRead(); // ferma la lettura interna del salvataggio
    const save = cache.saveTasks([task(1, 'Prima del logout')], []);
    const clear = cache.clearCache();
    release();
    await Promise.all([save, clear]);

    expect(await storedTitles()).toEqual([]);
  });
});
