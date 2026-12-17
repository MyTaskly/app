import AsyncStorage from '@react-native-async-storage/async-storage';
import { Task } from './taskService';
import { STORAGE_KEYS } from '../constants/authConstants';
import { emitTaskDeleted } from '../utils/eventEmitter';

// Estendi STORAGE_KEYS per includere le nuove chiavi
export const CACHE_KEYS = {
  ...STORAGE_KEYS,
  TASKS_CACHE: 'tasks_cache',
  CATEGORIES_CACHE: 'categories_cache',
  LAST_SYNC_TIMESTAMP: 'last_sync_timestamp',
  OFFLINE_CHANGES: 'offline_changes',
  CACHE_VERSION: 'cache_version'
};

export interface Category {
  id?: string | number;
  category_id?: number;
  name: string;
  description?: string;
}

export interface TasksCache {
  tasks: Task[];
  categories: Category[];
  lastSync: number;
  version: number;
}

// Deduplica i task per task_id (o id), tenendo l'ultima occorrenza
function dedupeTasks(tasks: Task[]): { tasks: Task[]; hasDuplicates: boolean } {
  const taskMap = new Map<string | number, Task>();
  let hasDuplicates = false;
  tasks.forEach((task) => {
    const taskId = task.task_id || task.id;
    if (taskId) {
      if (taskMap.has(taskId)) {
        hasDuplicates = true;
      }
      taskMap.set(taskId, task);
    }
  });
  return { tasks: Array.from(taskMap.values()), hasDuplicates };
}

export interface OfflineChange {
  id: string;
  type: 'CREATE' | 'UPDATE' | 'DELETE';
  entityType: 'TASK' | 'CATEGORY';
  data: any;
  timestamp: number;
}

class TaskCacheService {
  private static instance: TaskCacheService;
  private currentCacheVersion = 1;
  private saveQueue: Promise<void> = Promise.resolve(); // Queue to serialize concurrent saves
  // Coda separata per serializzare le letture-modifica-scrittura della coda offline
  private offlineQueue: Promise<void> = Promise.resolve();
  
  // In-memory cache per evitare letture ripetute da AsyncStorage
  private memoryCache: { tasks: Task[]; categories: Category[]; timestamp: number } | null = null;
  private memoryCacheTTL = 2000; // 2 secondi TTL per memoria cache
  // Cresce a ogni scrittura: una lettura iniziata prima di un salvataggio non
  // deve rimettere in memoria i dati che ha letto, ormai vecchi
  private cacheGeneration = 0;

  static getInstance(): TaskCacheService {
    if (!TaskCacheService.instance) {
      TaskCacheService.instance = new TaskCacheService();
    }
    return TaskCacheService.instance;
  }
  
  // Invalida la memory cache (da chiamare dopo modifiche)
  private invalidateMemoryCache(): void {
    this.memoryCache = null;
    this.cacheGeneration++;
  }

  // Metodo interno per salvare direttamente senza confronto (evita loop ricorsivi)
  private async _saveTasksDirect(tasks: Task[], categories: Category[]): Promise<void> {
    const cache: TasksCache = {
      tasks,
      categories,
      lastSync: Date.now(),
      version: this.currentCacheVersion
    };

    await AsyncStorage.setItem(CACHE_KEYS.TASKS_CACHE, JSON.stringify(cache));
    await AsyncStorage.setItem(CACHE_KEYS.LAST_SYNC_TIMESTAMP, cache.lastSync.toString());
    
    // Invalida memory cache
    this.invalidateMemoryCache();
  }

  // Metodo interno per leggere i task dalla cache senza deduplicazione ricorsiva
  private async _getCachedTasksRaw(): Promise<{ tasks: Task[], categories: Category[] }> {
    try {
      const cachedData = await AsyncStorage.getItem(CACHE_KEYS.TASKS_CACHE);

      if (!cachedData) {
        return { tasks: [], categories: [] };
      }

      const cache: TasksCache = JSON.parse(cachedData);

      // Verifica la versione della cache
      if (cache.version !== this.currentCacheVersion) {
        return { tasks: [], categories: [] };
      }

      return { tasks: cache.tasks || [], categories: cache.categories || [] };
    } catch (error) {
      console.error('[CACHE] Errore nel caricamento raw dalla cache:', error);
      return { tasks: [], categories: [] };
    }
  }

  // Carica i task dalla cache AsyncStorage (con memory cache)
  async getCachedTasks(): Promise<Task[]> {
    try {
      // Controlla memory cache prima (copia: chi modifica l'array non tocca la cache)
      const now = Date.now();
      if (this.memoryCache && (now - this.memoryCache.timestamp) < this.memoryCacheTTL) {
        return [...this.memoryCache.tasks];
      }

      const generation = this.cacheGeneration;
      const cachedData = await AsyncStorage.getItem(CACHE_KEYS.TASKS_CACHE);

      if (!cachedData) {
        return [];
      }

      const cache: TasksCache = JSON.parse(cachedData);

      // Verifica la versione della cache
      if (cache.version !== this.currentCacheVersion) {
        console.log('[CACHE] Versione cache obsoleta, pulizia...');
        await this.clearCache(false);
        return [];
      }

      // Deduplica i task basandosi su task_id (mantieni solo l'ultimo)
      const { tasks: deduplicatedTasks, hasDuplicates } = dedupeTasks(cache.tasks || []);

      if (hasDuplicates) {
        console.log(`[CACHE] 🧹 Rimossi ${(cache.tasks || []).length - deduplicatedTasks.length} duplicati dalla cache`);
        // La pulizia passa dalla coda dei salvataggi e rilegge i dati: scritta
        // fuori coda poteva sovrascrivere un salvataggio concorrente con la
        // copia letta qui, già vecchia
        await this.runExclusive(async () => {
          const { tasks: currentTasks, categories } = await this._getCachedTasksRaw();
          const deduped = dedupeTasks(currentTasks);
          if (deduped.hasDuplicates) {
            await this._saveTasksDirect(deduped.tasks, categories);
          }
        }).catch(() => undefined);
      }

      // Aggiorna memory cache solo se nel frattempo nessuno ha scritto
      if (generation === this.cacheGeneration) {
        this.memoryCache = {
          tasks: deduplicatedTasks,
          categories: cache.categories || [],
          timestamp: now
        };
      }

      return [...deduplicatedTasks];
    } catch (error) {
      console.error('[CACHE] Errore nel caricamento dalla cache:', error);
      return [];
    }
  }

  // Carica le categorie dalla cache
  async getCachedCategories(): Promise<Category[]> {
    try {
      const cachedData = await AsyncStorage.getItem(CACHE_KEYS.TASKS_CACHE);
      
      if (!cachedData) {
        return [];
      }

      const cache: TasksCache = JSON.parse(cachedData);
      return cache.categories || [];
    } catch (error) {
      console.error('[CACHE] Errore nel caricamento categorie dalla cache:', error);
      return [];
    }
  }

  // Esegue fn in modo esclusivo sulla coda di salvataggio della cache task.
  // Tutte le operazioni leggi-modifica-scrivi devono passare da qui, altrimenti due
  // aggiornamenti concorrenti leggono la stessa cache e l'ultimo sovrascrive il primo.
  // NB: dentro fn NON chiamare saveTasks() (deadlock): usare _saveTasksImpl().
  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.saveQueue.then(fn);
    this.saveQueue = result.then(
      () => undefined,
      error => {
        console.error('[CACHE] Errore nel salvataggio in cache (queued):', error);
      }
    );
    return result;
  }

  // Esegue fn in modo esclusivo sulla coda delle modifiche offline
  private runOfflineExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.offlineQueue.then(fn);
    this.offlineQueue = result.then(
      () => undefined,
      error => {
        console.error('[CACHE] Errore nella coda modifiche offline:', error);
      }
    );
    return result;
  }

  // Salva i task nella cache (serialized via promise queue to prevent data loss)
  async saveTasks(tasks: Task[], categories: Category[] = []): Promise<void> {
    // Chain onto the save queue so concurrent calls execute sequentially
    // instead of being silently dropped
    return this.runExclusive(() => this._saveTasksImpl(tasks, categories)).catch(() => undefined);
  }

  // Salva uno snapshot completo ricevuto dal server preservando i task creati offline
  // (ID temporaneo "temp_...") ancora in attesa di essere inviati: altrimenti sparirebbero
  // dalla cache e dalla UI fino al successivo sync.
  async saveServerSnapshot(tasks: Task[], categories: Category[] = []): Promise<Task[]> {
    const pendingTempIds = await this.getPendingCreateTempIds();
    return this.runExclusive(async () => {
      let merged = tasks;
      if (pendingTempIds.size > 0) {
        const { tasks: currentTasks } = await this._getCachedTasksRaw();
        const pendingLocal = currentTasks.filter(task =>
          pendingTempIds.has(String(task.id)) || pendingTempIds.has(String(task.task_id))
        );
        if (pendingLocal.length > 0) {
          merged = [...tasks, ...pendingLocal];
        }
      }
      await this._saveTasksImpl(merged, categories);
      return merged;
    });
  }

  // Internal implementation of saveTasks (runs serialized via queue)
  private async _saveTasksImpl(tasks: Task[], categories: Category[]): Promise<void> {
    try {
      console.log(`[CACHE] Salvando ${tasks.length} task in cache...`);
      
      // Carica i task attuali dalla cache per confronto usando il metodo raw (evita loop)
      const { tasks: currentTasks } = await this._getCachedTasksRaw();
      
      // Identifica task rimossi (presenti in cache ma non nei nuovi dati)
      const newTaskIds = new Set(tasks.map(task => task.task_id || task.id));
      const removedTasks = currentTasks.filter(task => 
        !newTaskIds.has(task.task_id) && !newTaskIds.has(task.id)
      );
      
      if (removedTasks.length > 0) {
        console.log(`[CACHE] RIMOZIONE TASK FANTASMA: ${removedTasks.length} task rimossi dal server`);
        removedTasks.forEach(removedTask => {
          console.log(`[CACHE] Task rimosso: "${removedTask.title}" (ID: ${removedTask.task_id || removedTask.id})`);
          // Emetti evento per notificare la rimozione del task fantasma
          emitTaskDeleted(removedTask.task_id || removedTask.id);
        });
      }
      
      // Verifica task senza categoria (né category_name né category_id)
      const problematicTasks = tasks.filter(task =>
        (!task.category_name || task.category_name === 'undefined') &&
        (task.category_id === undefined || task.category_id === null)
      );
      if (problematicTasks.length > 0) {
        console.warn(`[CACHE] ${problematicTasks.length} task senza categoria`);
      }
      
      const cache: TasksCache = {
        tasks,
        categories,
        lastSync: Date.now(),
        version: this.currentCacheVersion
      };

      await AsyncStorage.setItem(CACHE_KEYS.TASKS_CACHE, JSON.stringify(cache));
      await AsyncStorage.setItem(CACHE_KEYS.LAST_SYNC_TIMESTAMP, cache.lastSync.toString());
      
      // Invalida memory cache
      this.invalidateMemoryCache();
      
      console.log(`[CACHE] Salvati ${tasks.length} task e ${categories.length} categorie in cache`);
      if (removedTasks.length > 0) {
        console.log(`[CACHE] Cache pulita: ${removedTasks.length} task fantasma rimossi`);
      }
    } catch (error) {
      console.error('[CACHE] Errore nel salvataggio in cache:', error);
    }
  }

  // Salva singolo task nella cache (per aggiornamenti)
  async updateTaskInCache(updatedTask: Task): Promise<void> {
    try {
      const optimisticFlag = (updatedTask as any).isOptimistic ? '🔄 OPTIMISTIC' : '✅ CONFIRMED';
      console.log(`[CACHE] ${optimisticFlag} Aggiornando task in cache: "${updatedTask.title}", categoria="${updatedTask.category_name}", status="${updatedTask.status}"`);

      // Warn se il task non ha né category_name né category_id
      if ((!updatedTask.category_name || updatedTask.category_name === 'undefined') &&
          (updatedTask.category_id === undefined || updatedTask.category_id === null)) {
        console.warn(`[CACHE] ⚠️ ATTENZIONE: Tentativo di salvare task "${updatedTask.title}" senza categoria!`);
      }

      // IMPORTANTE: Rimuovi TUTTI i task con lo stesso ID per evitare duplicati
      const taskId = updatedTask.task_id || updatedTask.id;
      const tempId = (updatedTask as any).tempId;

      console.log(`[CACHE] Cercando task con ID: ${taskId}, tempId: ${tempId}`);

      // Verifica che abbiamo un ID valido
      if (!taskId) {
        console.error(`[CACHE] ❌ ERRORE: Task "${updatedTask.title}" non ha un ID valido!`);
        return;
      }

      await this.runExclusive(async () => {
        const { tasks: cachedTasks, categories } = await this._getCachedTasksRaw();
        console.log(`[CACHE] Task totali in cache prima dell'update: ${cachedTasks.length}`);

        // Versione attuale del task in cache: i campi non presenti nell'aggiornamento
        // (es. aggiornamenti parziali come { id, status }) vengono preservati
        let existingTask: Task | undefined;

        // Filtra via tutti i task che matchano l'ID corrente
        let filteredTasks = cachedTasks.filter(task => {
          const isMatch =
            (taskId && task.task_id && String(task.task_id) === String(taskId)) ||
            (taskId && task.id && String(task.id) === String(taskId)) ||
            (tempId && (task.id === tempId || task.task_id === tempId));

          if (isMatch) {
            console.log(`[CACHE] 🗑️ Rimosso duplicato task: "${task.title}" (ID: ${task.task_id || task.id}, status: ${task.status})`);
            if (!existingTask) {
              existingTask = task;
            }
          }

          return !isMatch;
      });

      console.log(`[CACHE] Task rimanenti dopo filtro: ${filteredTasks.length}`);

      // Se non abbiamo trovato nessun match ma il task ha un ID del server,
      // prova a trovare un task temporaneo con stesso titolo/categoria
      if (filteredTasks.length === cachedTasks.length &&
          updatedTask.task_id &&
          updatedTask.id &&
          !updatedTask.id.toString().startsWith('temp_')) {
        filteredTasks = filteredTasks.filter(task => {
          const isMatch = task.id &&
            task.id.toString().startsWith('temp_') &&
            task.title === updatedTask.title &&
            task.category_name === updatedTask.category_name;

          if (isMatch) {
            console.log(`[CACHE] 🗑️ Rimosso task temporaneo: "${task.title}" (${task.id} -> ${updatedTask.task_id})`);
          }

          return !isMatch;
        });
      }

      // Rimuovi il tempId prima di salvare definitivamente
      const { tempId: _, ...cleanedTask } = updatedTask as any;

      // Aggiungi il task aggiornato (ora unico), unito alla versione già in cache
      filteredTasks.push(existingTask ? { ...existingTask, ...cleanedTask } : cleanedTask);
      console.log(`[CACHE] ✅ Task aggiornato e salvato (totale duplicati rimossi: ${cachedTasks.length - filteredTasks.length + 1})`);

      await this._saveTasksImpl(filteredTasks, categories);
      });
    } catch (error) {
      console.error('[CACHE] Errore nell\'aggiornamento task in cache:', error);
    }
  }

  // Rimuovi task dalla cache
  async removeTaskFromCache(taskId: string | number): Promise<void> {
    try {
      await this.runExclusive(async () => {
        const { tasks: cachedTasks, categories } = await this._getCachedTasksRaw();
        const filteredTasks = cachedTasks.filter(task =>
          String(task.task_id) !== String(taskId) && String(task.id) !== String(taskId)
        );
        await this._saveTasksImpl(filteredTasks, categories);
      });
    } catch (error) {
      console.error('[CACHE] Errore nella rimozione task dalla cache:', error);
    }
  }

  // Rimuovi categoria dalla cache (per ID, con fallback su nome)
  async removeCategoryFromCache(categoryId: string | number, categoryName?: string): Promise<void> {
    try {
      await this.runExclusive(async () => {
        const { tasks: cachedTasks, categories: cachedCategories } = await this._getCachedTasksRaw();

        // Filtra le categorie per rimuovere quella eliminata (match per ID)
        const filteredCategories = cachedCategories.filter(category => {
          // Prima prova a matchare per category_id o id
          const catId = category.category_id ?? category.id;
          if (catId !== undefined && catId !== null) {
            return String(catId) !== String(categoryId);
          }
          // Fallback su nome solo se non c'è ID
          return categoryName ? category.name !== categoryName : true;
      });

      // Trova il nome della categoria rimossa per filtrare i task associati
      const removedCategory = cachedCategories.find(category => {
        const catId = category.category_id ?? category.id;
        if (catId !== undefined && catId !== null) {
          return String(catId) === String(categoryId);
        }
        return categoryName ? category.name === categoryName : false;
      });

      const removedCategoryName = removedCategory?.name || categoryName;

      // Rimuovi anche tutti i task associati a quella categoria
      const filteredTasks = removedCategoryName
        ? cachedTasks.filter(task => task.category_name !== removedCategoryName)
        : cachedTasks;

      await this._saveTasksImpl(filteredTasks, filteredCategories);
      console.log(`[CACHE] Categoria ID "${categoryId}" (${removedCategoryName || 'nome sconosciuto'}) rimossa dalla cache`);
      });
    } catch (error) {
      console.error('[CACHE] Errore nella rimozione categoria dalla cache:', error);
    }
  }

  // Ottieni timestamp dell'ultima sincronizzazione
  async getLastSyncTimestamp(): Promise<number> {
    try {
      const timestamp = await AsyncStorage.getItem(CACHE_KEYS.LAST_SYNC_TIMESTAMP);
      return timestamp ? parseInt(timestamp, 10) : 0;
    } catch (error) {
      console.error('[CACHE] Errore nel recupero timestamp sync:', error);
      return 0;
    }
  }

  // Salva una modifica offline per la sincronizzazione futura
  async saveOfflineChange(change: OfflineChange): Promise<void> {
    try {
      await this.runOfflineExclusive(async () => {
        const existingChanges = await this.getOfflineChanges();
        existingChanges.push(change);

        await AsyncStorage.setItem(CACHE_KEYS.OFFLINE_CHANGES, JSON.stringify(existingChanges));
      });
      console.log('[CACHE] Modifica offline salvata:', change.type, change.entityType);
    } catch (error) {
      console.error('[CACHE] Errore nel salvataggio modifica offline:', error);
    }
  }

  // Rimuove dalla coda le modifiche già processate (per ID) leggendo la coda ATTUALE,
  // così le modifiche aggiunte nel frattempo non vengono perse. Se idMap è fornita,
  // gli ID temporanei delle modifiche rimanenti vengono sostituiti con quelli del server.
  async removeOfflineChanges(changeIds: string[], idMap?: Map<string, string | number>): Promise<void> {
    await this.runOfflineExclusive(async () => {
      const toRemove = new Set(changeIds);
      const remaining = (await this.getOfflineChanges())
        .filter(change => !toRemove.has(change.id))
        .map(change => {
          if (!idMap || idMap.size === 0 || !change.data) return change;
          const currentId = String(change.data.id ?? change.data.task_id);
          if (!idMap.has(currentId)) return change;
          const serverId = idMap.get(currentId)!;
          return { ...change, data: { ...change.data, id: serverId, task_id: serverId } };
        });

      if (remaining.length > 0) {
        await AsyncStorage.setItem(CACHE_KEYS.OFFLINE_CHANGES, JSON.stringify(remaining));
      } else {
        await AsyncStorage.removeItem(CACHE_KEYS.OFFLINE_CHANGES);
      }
    });
  }

  // Rimuove tutte le modifiche offline pendenti relative a un task (per ID o tempId).
  // Restituisce true se tra queste c'era la CREATE (il task non esiste ancora sul server).
  async removePendingChangesForTask(taskId: string | number): Promise<boolean> {
    return this.runOfflineExclusive(async () => {
      const id = String(taskId);
      const changes = await this.getOfflineChanges();
      let hadPendingCreate = false;
      const remaining = changes.filter(change => {
        if (change.entityType !== 'TASK' || !change.data) return true;
        const matches =
          String(change.data.tempId) === id ||
          String(change.data.id) === id ||
          String(change.data.task_id) === id;
        if (matches && change.type === 'CREATE') {
          hadPendingCreate = true;
        }
        return !matches;
      });

      if (remaining.length !== changes.length) {
        if (remaining.length > 0) {
          await AsyncStorage.setItem(CACHE_KEYS.OFFLINE_CHANGES, JSON.stringify(remaining));
        } else {
          await AsyncStorage.removeItem(CACHE_KEYS.OFFLINE_CHANGES);
        }
      }
      return hadPendingCreate;
    });
  }

  // ID temporanei dei task creati offline e non ancora inviati al server
  async getPendingCreateTempIds(): Promise<Set<string>> {
    const changes = await this.getOfflineChanges();
    return new Set(
      changes
        .filter(change => change.type === 'CREATE' && change.entityType === 'TASK' && change.data?.tempId)
        .map(change => String(change.data.tempId))
    );
  }

  // Ottieni tutte le modifiche offline pendenti
  async getOfflineChanges(): Promise<OfflineChange[]> {
    try {
      const changesData = await AsyncStorage.getItem(CACHE_KEYS.OFFLINE_CHANGES);
      return changesData ? JSON.parse(changesData) : [];
    } catch (error) {
      console.error('[CACHE] Errore nel recupero modifiche offline:', error);
      return [];
    }
  }

  // Pulisci le modifiche offline dopo la sincronizzazione
  async clearOfflineChanges(): Promise<void> {
    try {
      await AsyncStorage.removeItem(CACHE_KEYS.OFFLINE_CHANGES);
      console.log('[CACHE] Modifiche offline pulite');
    } catch (error) {
      console.error('[CACHE] Errore nella pulizia modifiche offline:', error);
    }
  }

  // Verifica se ci sono dati in cache
  async hasCachedData(): Promise<boolean> {
    try {
      const cachedData = await AsyncStorage.getItem(CACHE_KEYS.TASKS_CACHE);
      return !!cachedData;
    } catch (error) {
      console.error('[CACHE] Errore nella verifica cache:', error);
      return false;
    }
  }

  // Pulisci completamente la cache.
  // includeOfflineChanges=false mantiene la coda delle modifiche non ancora sincronizzate
  // (da usare per i semplici "refresh": cancellarla significa perdere i dati dell'utente)
  async clearCache(includeOfflineChanges: boolean = true): Promise<void> {
    try {
      const keys = [
        CACHE_KEYS.TASKS_CACHE,
        CACHE_KEYS.CATEGORIES_CACHE,
        CACHE_KEYS.LAST_SYNC_TIMESTAMP,
      ];
      if (includeOfflineChanges) {
        keys.push(CACHE_KEYS.OFFLINE_CHANGES);
      }
      // In coda ai salvataggi: un salvataggio in corso non può ripopolare la
      // cache appena pulita (es. al logout)
      await this.runExclusive(async () => {
        if (includeOfflineChanges) {
          // Anche la coda offline ha il suo lock (nessuna sua operazione usa
          // quello della cache, quindi l'annidamento non può bloccarsi)
          await this.runOfflineExclusive(() => AsyncStorage.multiRemove(keys));
        } else {
          await AsyncStorage.multiRemove(keys);
        }
        // Invalida memory cache
        this.invalidateMemoryCache();
      });
      console.log('[CACHE] Cache completamente pulita');
    } catch (error) {
      console.error('[CACHE] Errore nella pulizia cache:', error);
    }
  }

  // Controlla e pulisce la cache se i task hanno category_name corrotti
  async checkAndFixCorruptedCache(): Promise<boolean> {
    try {
      const cachedTasks = await this.getCachedTasks();
      // Un task è corrotto solo se manca sia category_name sia category_id
      const corruptedTasks = cachedTasks.filter(task =>
        (!task.category_name || task.category_name === 'undefined') &&
        (task.category_id === undefined || task.category_id === null)
      );

      if (corruptedTasks.length > 0) {
        console.log(`[CACHE] 🔧 Trovati ${corruptedTasks.length} task senza categoria, pulizia cache...`);
        // Mantieni le modifiche offline: verranno comunque inviate al prossimo sync
        await this.clearCache(false);
        return true; // Indica che la cache è stata pulita
      }
      return false; // Indica che la cache è ok
    } catch (error) {
      console.error('[CACHE] Errore nel controllo della cache corrotta:', error);
      return false;
    }
  }

  // Ottieni statistiche della cache (usa metodo raw per evitare log eccessivi)
  async getCacheStats(): Promise<{
    taskCount: number;
    categoryCount: number;
    lastSync: Date | null;
    offlineChanges: number;
    cacheSize: number;
  }> {
    try {
      // Usa il metodo raw per evitare loop e log eccessivi
      const { tasks, categories } = await this._getCachedTasksRaw();
      const lastSyncTimestamp = await this.getLastSyncTimestamp();
      const offlineChanges = await this.getOfflineChanges();
      
      // Calcola dimensione approssimativa della cache
      const cachedData = await AsyncStorage.getItem(CACHE_KEYS.TASKS_CACHE);
      const cacheSize = cachedData ? new Blob([cachedData]).size : 0;

      return {
        taskCount: tasks.length,
        categoryCount: categories.length,
        lastSync: lastSyncTimestamp ? new Date(lastSyncTimestamp) : null,
        offlineChanges: offlineChanges.length,
        cacheSize
      };
    } catch (error) {
      console.error('[CACHE] Errore nel calcolo statistiche cache:', error);
      return {
        taskCount: 0,
        categoryCount: 0,
        lastSync: null,
        offlineChanges: 0,
        cacheSize: 0
      };
    }
  }

  // Verifica se la cache è obsoleta (oltre 1 ora)
  async isCacheStale(maxAge: number = 3600000): Promise<boolean> { // 1 ora default
    const lastSync = await this.getLastSyncTimestamp();
    const now = Date.now();
    return (now - lastSync) > maxAge;
  }

  // Forza la rimozione di un task specifico dalla cache (per debug/pulizia)
  async forceRemoveTaskFromCache(taskIdentifier: string | number): Promise<boolean> {
    try {
      console.log(`[CACHE] 🧹 Forzando rimozione task dalla cache: ${taskIdentifier}`);
      
      const removedCount = await this.runExclusive(async () => {
        const { tasks: cachedTasks, categories } = await this._getCachedTasksRaw();
        const filteredTasks = cachedTasks.filter(task => {
          const taskId = task.task_id || task.id;
          const matches = taskId === taskIdentifier || task.title === taskIdentifier;
          if (matches) {
            console.log(`[CACHE] ❌ Rimosso task forzatamente: "${task.title}" (ID: ${taskId})`);
          }
          return !matches;
        });
        if (filteredTasks.length < cachedTasks.length) {
          await this._saveTasksImpl(filteredTasks, categories);
        }
        return cachedTasks.length - filteredTasks.length;
      });

      if (removedCount > 0) {
        
        // Emetti evento per aggiornare UI
        emitTaskDeleted(taskIdentifier);
        
        console.log(`[CACHE] ✅ Rimozione forzata completata: ${removedCount} task rimossi`);
        return true;
      } else {
        console.log(`[CACHE] ⚠️ Task con identificatore "${taskIdentifier}" non trovato in cache`);
        return false;
      }
    } catch (error) {
      console.error('[CACHE] Errore nella rimozione forzata:', error);
      return false;
    }
  }

  // Debug: Lista tutti i task in cache con dettagli
  async debugListCachedTasks(): Promise<void> {
    try {
      const cachedTasks = await this.getCachedTasks();
      console.log(`[CACHE DEBUG] 📋 Task totali in cache: ${cachedTasks.length}`);
      
      cachedTasks.forEach((task, index) => {
        const taskId = task.task_id || task.id;
        console.log(`[CACHE DEBUG] ${index + 1}. "${task.title}" (ID: ${taskId}) - Status: ${task.status} - Categoria: ${task.category_name}`);
      });
      
      const lastSync = await this.getLastSyncTimestamp();
      const lastSyncDate = lastSync ? new Date(lastSync).toISOString() : 'Mai';
      console.log(`[CACHE DEBUG] 🕒 Ultimo sync: ${lastSyncDate}`);
    } catch (error) {
      console.error('[CACHE DEBUG] Errore nel debug listing:', error);
    }
  }
}

export default TaskCacheService;
export { TaskCacheService };