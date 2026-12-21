import { TaskCacheService, OfflineChange } from './TaskCacheService';
import StorageManager from './StorageManager';
import NetworkService, { NetworkState } from './NetworkService';
import axios from './axiosInstance';
import { emitTasksSynced, emitTaskAdded, emitTaskDeleted, emitRecurringTasksChanged } from '../utils/eventEmitter';
import { recurringTaskService, buildRecurringTaskPayload } from './recurringTaskService';
import {
  trackOfflineOperation,
  trackOfflineSyncCompleted,
} from './analyticsService';

// Lazy import per evitare require cycle con taskService
async function getTaskServiceFunctions() {
  const taskService = await import('./taskService');
  return {
    // useCache=false: devono leggere DAVVERO dal server. Con la cache attiva restituivano
    // la cache stessa (e accodavano un altro GET_TASKS), quindi il "sync dal server"
    // non scaricava mai nulla di nuovo finché la cache non era vuota.
    getTasksFromAPI: () => taskService.getAllTasks(false),
    getCategoriesFromAPI: () => taskService.getCategories(false),
    addTaskToAPI: taskService.addTask,
    updateTaskToAPI: taskService.updateTask,
    deleteTaskFromAPI: taskService.deleteTask,
  };
}

// Esito della riproduzione di una modifica offline
type ReplayOutcome = 'done' | 'drop' | 'retry';

// Errori di rete / server temporanei -> riprova più tardi; altri 4xx -> la modifica
// non potrà mai andare a buon fine e va scartata (altrimenti blocca la coda per sempre)
function classifyReplayError(error: any): ReplayOutcome {
  const status = error?.response?.status;
  if (!status) return 'retry';
  if (status >= 500 || status === 401 || status === 408 || status === 429) return 'retry';
  return 'drop';
}

const isTempId = (id: unknown): boolean => typeof id === 'string' && id.startsWith('temp_');

export interface SyncStatus {
  isOnline: boolean;
  isSyncing: boolean;
  lastSync: Date | null;
  pendingChanges: number;
  errors: string[];
}

export interface SyncOperation {
  id: string;
  type: 'GET_TASKS' | 'GET_CATEGORIES' | 'CREATE_TASK' | 'UPDATE_TASK' | 'DELETE_TASK';
  data?: any;
  retries: number;
  timestamp: number;
}

class SyncManager {
  private static instance: SyncManager;
  private cacheService: TaskCacheService | null = null;
  private storageManager: StorageManager | null = null;
  private networkService: NetworkService | null = null;
  private syncQueue: SyncOperation[] = [];
  private isSyncing = false;
  private isOnline = false;
  private retryDelays = [1000, 5000, 15000, 60000]; // Exponential backoff
  private syncListeners: ((status: SyncStatus) => void)[] = [];
  private networkListener: (() => void) | null = null;
  private syncInterval: NodeJS.Timeout | null = null;
  private initialized = false;
  private lastSyncDataFromServer: number = 0; // Timestamp ultimo sync per throttling
  private syncDataThrottleMs: number = 5000; // Minimo 5 secondi tra sync dal server
  // Promise del primo controllo di rete: startSync la attende prima di decidere se è online
  private networkReady: Promise<void> | null = null;
  // Replay della coda offline in corso (evita invii doppi della stessa modifica)
  private offlineSyncPromise: Promise<void> | null = null;

  static getInstance(): SyncManager {
    if (!SyncManager.instance) {
      SyncManager.instance = new SyncManager();
    }
    return SyncManager.instance;
  }

  private ensureInitialized(): void {
    if (!this.initialized) {
      this.cacheService = TaskCacheService.getInstance();
      this.storageManager = StorageManager.getInstance();
      this.networkService = NetworkService.getInstance();
      this.networkReady = this.initializeNetworkListener();
      this.initialized = true;
    }
  }

  // Inizializza il listener per lo stato della rete
  private async initializeNetworkListener(): Promise<void> {
    try {
      // Controlla stato iniziale
      const networkState = await this.networkService!.getNetworkState();
      this.isOnline = networkState.isConnected;

      // Listener per cambiamenti di stato rete
      this.networkListener = this.networkService!.addNetworkListener((state: NetworkState) => {
        const wasOnline = this.isOnline;
        this.isOnline = state.isConnected;

        console.log('[SYNC] Stato rete cambiato:', wasOnline ? 'online' : 'offline', '->', this.isOnline ? 'online' : 'offline');

        // Se siamo tornati online, avvia la sincronizzazione
        if (!wasOnline && this.isOnline) {
          console.log('[SYNC] Rete ripristinata, avvio sync automatico');
          setTimeout(() => this.startSync(), 1000); // Delay per stabilizzare la connessione
        }

        this.notifyListeners();
      });

      // Avvia sync periodico se online
      if (this.isOnline) {
        this.startPeriodicSync();
      }
    } catch (error) {
      console.error('[SYNC] Errore nell\'inizializzazione network listener:', error);
    }
  }

  // Avvia sincronizzazione periodica intelligente
  private startPeriodicSync(): void {
    if (this.syncInterval) {
      clearInterval(this.syncInterval);
    }

    // Sync ogni 5 minuti quando l'app è attiva
    this.syncInterval = setInterval(async () => {
      if (this.isOnline && !this.isSyncing) {
        const cacheStats = await this.cacheService!.getCacheStats();
        
        // Sync solo se ci sono modifiche offline o cache obsoleta
        if (cacheStats.offlineChanges > 0 || await this.cacheService!.isCacheStale()) {
          console.log('[SYNC] Sync periodico avviato');
          await this.startSync();
        }
      }
    }, 5 * 60 * 1000); // 5 minuti
  }

  // Avvia il processo di sincronizzazione
  async startSync(force: boolean = false): Promise<void> {
    this.ensureInitialized();
    
    if (this.isSyncing && !force) {
      console.log('[SYNC] Sincronizzazione già in corso');
      return;
    }

    // Al primo avvio isOnline è false finché il controllo di rete non termina:
    // senza attenderlo, il sync delle modifiche offline all'avvio veniva sempre saltato
    if (this.networkReady) {
      await this.networkReady;
    }

    if (!this.isOnline) {
      console.log('[SYNC] Offline - sincronizzazione rimandata');
      return;
    }

    try {
      this.isSyncing = true;
      this.notifyListeners();
      
      console.log('[SYNC] Inizio sincronizzazione...');

      // 1. Prima sincronizza le modifiche offline
      await this.syncOfflineChanges();

      // 2. Poi aggiorna i dati dal server
      await this.syncDataFromServer();

      console.log('[SYNC] Sincronizzazione completata con successo');
    } catch (error) {
      console.error('[SYNC] Errore nella sincronizzazione:', error);
      this.addSyncOperation('GET_TASKS', {}); // Riprova più tardi
    } finally {
      this.isSyncing = false;
      this.notifyListeners();
    }
  }

  // Invia le modifiche offline in coda (se online). Da usare prima di scaricare uno snapshot
  // completo dal server, che altrimenti sovrascriverebbe in cache le modifiche non ancora inviate
  async flushOfflineChanges(): Promise<void> {
    this.ensureInitialized();
    if (this.networkReady) {
      await this.networkReady;
    }
    if (!this.isOnline) {
      return;
    }
    try {
      await this.syncOfflineChanges();
    } catch (error) {
      console.error('[SYNC] Errore nell\'invio delle modifiche offline:', error);
    }
  }

  // Sincronizza le modifiche offline con il server
  private async syncOfflineChanges(): Promise<void> {
    // Un solo replay alla volta: due replay concorrenti (es. startSync + GET_TASKS)
    // invierebbero due volte la stessa CREATE creando task duplicati
    if (this.offlineSyncPromise) {
      return this.offlineSyncPromise;
    }
    this.offlineSyncPromise = this.replayOfflineChanges().finally(() => {
      this.offlineSyncPromise = null;
    });
    return this.offlineSyncPromise;
  }

  private async replayOfflineChanges(): Promise<void> {
    const offlineChanges = await this.cacheService!.getOfflineChanges();
    
    if (offlineChanges.length === 0) {
      return;
    }

    console.log(`[SYNC] Sincronizzazione di ${offlineChanges.length} modifiche offline`);

    // Mappa ID temporaneo -> ID reale assegnato dal server alle CREATE riprodotte
    const idMap = new Map<string, string | number>();
    let syncedCount = 0;

    // Le modifiche vengono riprodotte IN ORDINE chiamando direttamente l'API.
    // Prima venivano usate addTask/updateTask/deleteTask di taskService, che in caso di
    // errore ri-accodano la modifica e NON lanciano eccezioni: la modifica risultava
    // "sincronizzata", veniva rimossa dalla coda e quella ri-accodata veniva poi
    // cancellata da clearOfflineChanges() -> perdita di dati (e task duplicati in cache).
    for (const change of offlineChanges) {
      let outcome: ReplayOutcome;
      try {
        outcome = await this.processOfflineChange(change, idMap);
      } catch (error) {
        outcome = classifyReplayError(error);
        console.error(`[SYNC] Errore nella sincronizzazione modifica ${change.id} (${outcome}):`, error);
      }

      if (outcome === 'retry') {
        // Server non raggiungibile: interrompi mantenendo l'ordine delle modifiche
        console.log('[SYNC] Sincronizzazione modifiche offline interrotta, verrà ritentata');
        break;
      }

      // Rimuovi subito la modifica processata dalla coda ATTUALE (che può contenere
      // modifiche aggiunte nel frattempo) e aggiorna gli ID temporanei di quelle rimanenti
      await this.cacheService!.removeOfflineChanges([change.id], idMap);
      if (outcome === 'done') {
        syncedCount++;
      }
    }

    if (syncedCount > 0) {
      console.log(`[SYNC] Sincronizzate ${syncedCount} modifiche offline`);
      // ── Analytics: traccia sync offline completato ──
      trackOfflineSyncCompleted(syncedCount);
    }
  }

  // Processa una singola modifica offline chiamando direttamente l'API
  private async processOfflineChange(
    change: OfflineChange,
    idMap: Map<string, string | number>
  ): Promise<ReplayOutcome> {
    if (change.entityType !== 'TASK' || !change.data) {
      console.warn(`[SYNC] Modifica offline non supportata, scartata: ${change.type} ${change.entityType}`);
      return 'drop';
    }

    const resolveId = (data: any) => {
      const rawId = data.id ?? data.task_id;
      return idMap.get(String(rawId)) ?? rawId;
    };

    switch (change.type) {
      case 'CREATE': {
        const { tempId, id: _id, task_id: _taskId, ...payload } = change.data;
        if (payload.is_recurring) {
          return this.replayRecurringCreate(payload, tempId);
        }
        const response = await axios.post('/tasks', payload);
        const serverId = response.data?.task_id;
        if (tempId && serverId) {
          idMap.set(String(tempId), serverId);
          await this.replaceTempTask(String(tempId), serverId, payload);
        }
        return 'done';
      }

      case 'UPDATE': {
        const taskId = resolveId(change.data);
        if (taskId === undefined || taskId === null || isTempId(taskId)) {
          // Task mai creato sul server (CREATE scartata): niente da aggiornare
          return 'drop';
        }
        const { id: _id, task_id: _taskId, tempId: _tempId, ...payload } = change.data;
        await axios.put(`/tasks/${taskId}`, payload);
        return 'done';
      }

      case 'DELETE': {
        const taskId = resolveId(change.data);
        if (taskId === undefined || taskId === null || isTempId(taskId)) {
          return 'done';
        }
        try {
          await axios.delete(`/tasks/${taskId}`);
        } catch (error: any) {
          // Già eliminato sul server: obiettivo raggiunto
          if (error?.response?.status === 404) {
            return 'done';
          }
          throw error;
        }
        return 'done';
      }

      default:
        console.warn(`[SYNC] Tipo di modifica non supportato, scartata: ${change.type}`);
        return 'drop';
    }
  }

  // Creazione ricorrente messa in coda da una versione precedente dell'app (con
  // is_recurring e la ricorrenza annidata, inviata a POST /tasks che la
  // trasformava in un task singolo): va all'API dei task ricorrenti, e il task
  // temporaneo esce dalla cache perché i ricorrenti non ci stanno.
  private async replayRecurringCreate(data: any, tempId?: string): Promise<ReplayOutcome> {
    const recurrence = data.recurrence || {};
    const pattern = recurrence.pattern ?? data.recurrence_pattern;
    const daysOfWeek = recurrence.days_of_week ?? data.recurrence_days_of_week;
    // Una ricorrenza non valida verrebbe rifiutata a ogni tentativo (e un errore
    // senza risposta del server bloccherebbe la coda): si scarta subito
    const valid = !!pattern && (pattern !== 'weekly' || (Array.isArray(daysOfWeek) && daysOfWeek.length > 0));

    if (valid) {
      const payload = buildRecurringTaskPayload({
        title: data.title,
        description: data.description,
        dueDate: data.end_time,
        priority: data.priority,
        categoryId: await this.findCategoryId(data.category_id, data.category_name),
        recurrence: {
          pattern,
          interval: recurrence.interval ?? data.recurrence_interval,
          days_of_week: daysOfWeek,
          day_of_month: recurrence.day_of_month ?? data.recurrence_day_of_month,
          end_type: recurrence.end_type ?? data.recurrence_end_type,
          end_date: recurrence.end_date ?? data.recurrence_end_date,
          end_count: recurrence.end_count ?? data.recurrence_end_count,
        },
      });
      await recurringTaskService.createRecurringTask(payload);
      emitRecurringTasksChanged();
    } else {
      console.warn('[SYNC] Task ricorrente offline con ricorrenza non valida, scartato:', data.title);
    }

    if (tempId) {
      await this.cacheService!.removeTaskFromCache(tempId);
      emitTaskDeleted(tempId);
    }
    return valid ? 'done' : 'drop';
  }

  // ID numerico della categoria: category_id se valido, altrimenti per nome dalla cache
  private async findCategoryId(categoryId: unknown, categoryName?: string): Promise<number | null> {
    const direct = Number(categoryId);
    if (Number.isFinite(direct) && direct > 0) {
      return direct;
    }
    if (!categoryName) {
      return null;
    }
    const categories = await this.cacheService!.getCachedCategories();
    const match = categories.find(category => category.name === categoryName);
    const id = Number(match?.category_id ?? match?.id);
    return Number.isFinite(id) && id > 0 ? id : null;
  }

  // Sostituisce in cache (e nella UI) il task temporaneo con quello creato sul server
  private async replaceTempTask(tempId: string, serverId: string | number, payload: any): Promise<void> {
    try {
      const cachedTasks = await this.cacheService!.getCachedTasks();
      const tempTask = cachedTasks.find(task => String(task.id) === tempId || String(task.task_id) === tempId);
      const serverTask: any = {
        ...payload,
        ...(tempTask || {}),
        id: serverId,
        task_id: serverId,
        tempId,
      };
      await this.cacheService!.updateTaskInCache(serverTask);
      const { tempId: _tempId, ...taskForUi } = serverTask;
      emitTaskAdded(taskForUi);
    } catch (error) {
      console.error('[SYNC] Errore nell\'aggiornamento del task temporaneo in cache:', error);
    }
  }

  // Sincronizza i dati dal server (con throttling)
  private async syncDataFromServer(): Promise<void> {
    // Throttling: evita sync troppo frequenti
    const now = Date.now();
    const timeSinceLastSync = now - this.lastSyncDataFromServer;
    if (timeSinceLastSync < this.syncDataThrottleMs) {
      console.log(`[SYNC] ⏳ Throttling: sync saltato (ultimo sync ${timeSinceLastSync}ms fa, minimo ${this.syncDataThrottleMs}ms)`);
      return;
    }
    this.lastSyncDataFromServer = now;

    try {
      // Senza autenticazione getAllTasks(false)/getCategories(false) restituiscono liste
      // vuote: salvarle cancellerebbe l'intera cache locale
      const { checkAndRefreshAuth } = await import('./authService');
      const authStatus = await checkAndRefreshAuth();
      if (!authStatus.isAuthenticated) {
        console.log('[SYNC] Utente non autenticato, aggiornamento dal server saltato');
        return;
      }

      console.log('[SYNC] 🔄 Aggiornamento dati dal server...');

      // Carica tasks e categorie dal server
      const { getTasksFromAPI, getCategoriesFromAPI } = await getTaskServiceFunctions();
      const [serverTasks, categories] = await Promise.all([
        getTasksFromAPI(),
        getCategoriesFromAPI()
      ]);

      console.log(`[SYNC] 📡 Ricevuti dal server: ${(serverTasks || []).length} task, ${(categories || []).length} categorie`);

      // Merge con la cache esistente per preservare i campi di ricorrenza che il server
      // potrebbe non includere nel list endpoint (is_recurring, recurrence_pattern, ecc.)
      const existingTasks = await this.cacheService!.getCachedTasks();
      const existingById = new Map(
        existingTasks.map(t => [String(t.task_id || t.id), t])
      );

      const mergedTasks = (serverTasks || []).map((serverTask: any) => {
        const taskId = String(serverTask.task_id || serverTask.id);
        const existing = existingById.get(taskId);
        if (!existing) return serverTask;

        return {
          ...serverTask,
          // Preserva i campi ricorrenza se il server non li restituisce (undefined/null)
          is_recurring: serverTask.is_recurring ?? existing.is_recurring,
          recurrence_pattern: serverTask.recurrence_pattern ?? existing.recurrence_pattern,
          recurrence_interval: serverTask.recurrence_interval ?? existing.recurrence_interval,
          recurrence_end_type: serverTask.recurrence_end_type ?? existing.recurrence_end_type,
          recurrence_days_of_week: serverTask.recurrence_days_of_week ?? existing.recurrence_days_of_week,
          recurrence_day_of_month: serverTask.recurrence_day_of_month ?? existing.recurrence_day_of_month,
          recurrence_end_date: serverTask.recurrence_end_date ?? existing.recurrence_end_date,
          recurrence_end_count: serverTask.recurrence_end_count ?? existing.recurrence_end_count,
        };
      });

      // Salva nella cache (questo triggerà anche la rimozione dei task fantasma),
      // preservando i task creati offline non ancora inviati
      const savedTasks = await this.cacheService!.saveServerSnapshot(mergedTasks, categories || []);

      console.log(`[SYNC] ✅ Sincronizzazione completata: ${savedTasks.length} task e ${(categories || []).length} categorie`);

      // Emetti evento di sincronizzazione completata
      console.log('[SYNC] 📢 Emitting TASKS_SYNCED event');
      emitTasksSynced(savedTasks, categories || []);
    } catch (error) {
      console.error('[SYNC] ❌ Errore nell\'aggiornamento dati dal server:', error);
      throw error;
    }
  }

  // Aggiungi un'operazione alla coda di sincronizzazione
  addSyncOperation(type: SyncOperation['type'], data: any = {}): void {
    // Deduplicazione: evita operazioni GET_TASKS duplicate nella coda
    if (type === 'GET_TASKS') {
      const existingGetTasks = this.syncQueue.find(op => op.type === 'GET_TASKS');
      if (existingGetTasks) {
        console.log('[SYNC] ⏭️ GET_TASKS già in coda, skip duplicato');
        return;
      }
    }

    const operation: SyncOperation = {
      id: `${type}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      type,
      data,
      retries: 0,
      timestamp: Date.now()
    };

    this.syncQueue.push(operation);
    console.log(`[SYNC] Operazione aggiunta alla coda: ${type}`);

    // Avvia sync se online
    if (this.isOnline && !this.isSyncing) {
      setTimeout(() => this.processSyncQueue(), 100);
    }
  }

  // Processa la coda di sincronizzazione
  private async processSyncQueue(): Promise<void> {
    if (this.syncQueue.length === 0 || !this.isOnline) {
      return;
    }

    const operation = this.syncQueue.shift();
    if (!operation) return;

    try {
      await this.processOperation(operation);
    } catch (error) {
      console.error(`[SYNC] Errore nell'operazione ${operation.type}:`, error);
      
      // Retry con exponential backoff
      if (operation.retries < this.retryDelays.length) {
        const delay = this.retryDelays[operation.retries];
        operation.retries++;
        
        setTimeout(() => {
          this.syncQueue.unshift(operation); // Rimetti in testa alla coda
          this.processSyncQueue();
        }, delay);
        
        console.log(`[SYNC] Retry operazione ${operation.type} in ${delay}ms (tentativo ${operation.retries})`);
      } else {
        console.error(`[SYNC] Operazione ${operation.type} fallita dopo ${operation.retries} tentativi`);
      }
    }

    // Continua con la prossima operazione
    if (this.syncQueue.length > 0) {
      setTimeout(() => this.processSyncQueue(), 100);
    }
  }

  // Processa una singola operazione
  private async processOperation(operation: SyncOperation): Promise<void> {
    switch (operation.type) {
      case 'GET_TASKS':
        // Invia prima le modifiche offline, altrimenti lo snapshot del server
        // sovrascriverebbe in cache le modifiche locali non ancora sincronizzate
        await this.syncOfflineChanges();
        await this.syncDataFromServer();
        break;
        
      case 'CREATE_TASK': {
        const { addTaskToAPI } = await getTaskServiceFunctions();
        await addTaskToAPI(operation.data);
        break;
      }
        
      case 'UPDATE_TASK': {
        const { updateTaskToAPI } = await getTaskServiceFunctions();
        await updateTaskToAPI(operation.data.id, operation.data.task);
        break;
      }
        
      case 'DELETE_TASK': {
        const { deleteTaskFromAPI } = await getTaskServiceFunctions();
        await deleteTaskFromAPI(operation.data.id);
        break;
      }
        
      default:
        throw new Error(`Operazione non supportata: ${operation.type}`);
    }
  }

  // Salva una modifica offline
  async saveOfflineChange(type: OfflineChange['type'], entityType: OfflineChange['entityType'], data: any): Promise<void> {
    this.ensureInitialized();
    
    const change: OfflineChange = {
      id: `${type}_${entityType}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      type,
      entityType,
      data,
      timestamp: Date.now()
    };

    await this.cacheService!.saveOfflineChange(change);
    console.log(`[SYNC] Modifica offline salvata: ${type} ${entityType}`);
    
    // ── Analytics: traccia operazione offline ──
    trackOfflineOperation(type as 'CREATE' | 'UPDATE' | 'DELETE');
    
    this.notifyListeners();
  }

  // Ottieni lo stato di sincronizzazione
  async getSyncStatus(): Promise<SyncStatus> {
    this.ensureInitialized();
    
    const cacheStats = await this.cacheService!.getCacheStats();
    
    return {
      isOnline: this.isOnline,
      isSyncing: this.isSyncing,
      lastSync: cacheStats.lastSync,
      pendingChanges: cacheStats.offlineChanges,
      errors: [] // TODO: implementare tracking errori
    };
  }

  // Aggiungi listener per cambiamenti di stato
  addSyncListener(listener: (status: SyncStatus) => void): void {
    this.syncListeners.push(listener);
  }

  // Rimuovi listener
  removeSyncListener(listener: (status: SyncStatus) => void): void {
    const index = this.syncListeners.indexOf(listener);
    if (index > -1) {
      this.syncListeners.splice(index, 1);
    }
  }

  // Notifica tutti i listener
  private async notifyListeners(): Promise<void> {
    const status = await this.getSyncStatus();
    this.syncListeners.forEach(listener => {
      try {
        listener(status);
      } catch (error) {
        console.error('[SYNC] Errore nel listener:', error);
      }
    });
  }

  // Pulizia risorse
  cleanup(): void {
    if (this.networkListener) {
      this.networkListener(); // È già una funzione di cleanup
      this.networkListener = null;
    }
    
    if (this.syncInterval) {
      clearInterval(this.syncInterval);
      this.syncInterval = null;
    }
    
    this.networkService?.cleanup();
    this.syncListeners = [];
    this.syncQueue = [];
  }

  // Forza sincronizzazione completa (per debug/reset)
  async forceFullSync(): Promise<void> {
    console.log('[SYNC] Avvio sincronizzazione forzata completa');
    
    // Pulisci cache (mantenendo le modifiche offline, che il sync invierà al server)
    this.ensureInitialized();
    await this.cacheService!.clearCache(false);
    
    // Avvia sync
    await this.startSync(true);
  }

  // Verifica conflitti (placeholder per implementazione futura)
  async checkForConflicts(): Promise<boolean> {
    // TODO: Implementare logica per rilevare conflitti
    // Confrontare timestamp server vs locale
    return false;
  }
}

export default SyncManager;