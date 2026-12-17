import React, { useState, useEffect, useCallback, useRef } from 'react';
import { View, ScrollView, StyleSheet, Alert, ActivityIndicator, Modal, Pressable, TouchableOpacity } from 'react-native';
import { useTranslation } from 'react-i18next';
import dayjs from 'dayjs';
import { Task as TaskType, getAllTasks, addTask, deleteTask, updateTask, completeTask, disCompleteTask } from '../../services/taskService';
import { TaskCacheService } from '../../services/TaskCacheService';
import SyncManager, { SyncStatus } from '../../services/SyncManager';
import AppInitializer from '../../services/AppInitializer';
import eventEmitter, { EVENTS } from '../../utils/eventEmitter';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import CalendarGrid from './CalendarGrid';
import Task from '../Task/Task';
import AddTask from '../Task/AddTask';
import QuickVoiceAdd from '../BotChat/QuickVoiceAdd';
import { addTaskToList } from '../TaskList/types';
import { recurrenceToTaskFields, RecurrenceInput } from '../../services/recurringTaskService';
import { LoadingState, EmptyState, StatusChip, AppText } from '../UI/foundation';

const MONTH_KEYS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'
];

const CalendarView: React.FC = () => {
  const { t } = useTranslation();
  const [selectedDate, setSelectedDate] = useState<string>(dayjs().format('YYYY-MM-DD'));
  const [tasks, setTasks] = useState<TaskType[]>([]);
  const [showAddTask, setShowAddTask] = useState(false);
  const [voiceAddModalVisible, setVoiceAddModalVisible] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);

  // Servizi
  const cacheService = useRef(TaskCacheService.getInstance()).current;
  const syncManager = useRef(SyncManager.getInstance()).current;
  const appInitializer = useRef(AppInitializer.getInstance()).current;
  
  // Funzione per sanitizzare le stringhe
  const sanitizeString = (value: any): string => {
    if (typeof value === 'string') {
      return value.trim();
    }
    if (value === null || value === undefined) {
      return '';
    }
    return String(value).trim();
  };

  // Funzione per filtrare task completati (coerente con Category.tsx)
  const filterIncompleteTasks = useCallback((tasks: TaskType[]) => {
    return tasks.filter(task => {
      const status = task.status?.toLowerCase() || '';
      const isIncomplete = status !== "completato" && status !== "completed" && status !== "archiviato" && status !== "archived";
      console.log(`[CALENDAR] Filtro task "${task.title}": status="${status}", incluso=${isIncomplete}`);
      return isIncomplete;
    });
  }, []);

  // Funzione per caricare gli impegni (con cache e supporto caricamento sincrono)
  const fetchTasks = useCallback(async () => {
    try {
      setIsLoading(true);
      console.log("[CALENDAR] Inizio caricamento task...");
      
      // Controlla se AppInitializer ha già i dati pronti
      if (appInitializer.isDataReady()) {
        console.log("[CALENDAR] Dati già caricati da AppInitializer");
        const cachedTasks = await cacheService.getCachedTasks();
        if (cachedTasks.length > 0) {
          console.log("[CALENDAR] Task dalla cache AppInitializer:", cachedTasks.length);
          const filteredTasks = filterIncompleteTasks(cachedTasks);
          console.log("[CALENDAR] Task non completati:", filteredTasks.length, "di", cachedTasks.length);
          setTasks(filteredTasks);
          setIsLoading(false);
          return;
        }
      }
      
      // Se AppInitializer sta ancora caricando, aspetta con timeout breve
      const dataReady = await appInitializer.waitForDataLoad(3000); // 3 secondi max
      if (dataReady) {
        console.log("[CALENDAR] Dati pronti dopo attesa AppInitializer");
        const cachedTasks = await cacheService.getCachedTasks();
        if (cachedTasks.length > 0) {
          console.log("[CALENDAR] Task dalla cache (post-wait):", cachedTasks.length);
          const filteredTasks = filterIncompleteTasks(cachedTasks);
          console.log("[CALENDAR] Task non completati:", filteredTasks.length, "di", cachedTasks.length);
          setTasks(filteredTasks);
          setIsLoading(false);
          return;
        }
      }
      
      // Fallback al comportamento originale se AppInitializer non è pronto
      console.log("[CALENDAR] Fallback al caricamento cache/API diretto");
      
      // Prima carica dalla cache per UI immediata
      const cachedTasks = await cacheService.getCachedTasks();
      if (cachedTasks.length > 0) {
        console.log("[CALENDAR] Task dalla cache:", cachedTasks.length);
        const filteredCachedTasks = filterIncompleteTasks(cachedTasks);
        console.log("[CALENDAR] Task non completati dalla cache:", filteredCachedTasks.length, "di", cachedTasks.length);
        setTasks(filteredCachedTasks);
        setIsLoading(false); // UI immediatamente reattiva
      }
      
      // Poi carica dal server/cache con sync in background
      const tasksData = await getAllTasks(true); // usa cache con sync background
      console.log("[CALENDAR] Task ricevuti:", tasksData);
      if (Array.isArray(tasksData)) {
        const filteredTasksData = filterIncompleteTasks(tasksData);
        console.log("[CALENDAR] Task non completati ricevuti:", filteredTasksData.length, "di", tasksData.length);
        setTasks(filteredTasksData);
        console.log("[CALENDAR] Task impostati correttamente:", filteredTasksData.length, "task non completati");
      } else {
        console.warn("[CALENDAR] I dati ricevuti non sono un array:", tasksData);
      }
    } catch (error) {
      console.error("[CALENDAR] Errore nel recupero degli impegni:", error);
      if (error.response) {
        console.error("[CALENDAR] Dettagli errore:", {
          status: error.response.status,
          statusText: error.response.statusText,
          data: error.response.data
        });
      }
      
      // In caso di errore, usa solo la cache se disponibile
      const cachedTasks = await cacheService.getCachedTasks();
      if (cachedTasks.length > 0) {
        const filteredFallbackTasks = filterIncompleteTasks(cachedTasks);
        console.log("[CALENDAR] Utilizzando cache come fallback:", filteredFallbackTasks.length, "task non completati di", cachedTasks.length);
        setTasks(filteredFallbackTasks);
      }
    } finally {
      setIsLoading(false);
    }
  }, [cacheService, appInitializer, filterIncompleteTasks]);

  // Setup listener per stato sync
  useEffect(() => {
    const handleSyncStatus = (status: SyncStatus) => {
      setSyncStatus(status);
    };
    
    syncManager.addSyncListener(handleSyncStatus);
    
    // Ottieni stato iniziale
    syncManager.getSyncStatus().then(setSyncStatus);
    
    return () => {
      syncManager.removeSyncListener(handleSyncStatus);
    };
  }, [syncManager]);

  // Setup listeners per eventi task in tempo reale
  useEffect(() => {
    const handleTaskAdded = (newTask: TaskType) => {
      console.log('[CALENDAR] Task added event received:', newTask.title);
      // Solo aggiungi task non completati
      const isIncompleteTask = filterIncompleteTasks([newTask]).length > 0;
      if (!isIncompleteTask) {
        console.log('[CALENDAR] Task completato ignorato:', newTask.title);
        return;
      }
      
      setTasks(prevTasks => {
        // Evita duplicati
        if (prevTasks.some(task => 
          (task.id === newTask.id) || 
          (task.task_id === newTask.task_id) ||
          (newTask.id && task.task_id === newTask.id) ||
          (newTask.task_id && task.id === newTask.task_id)
        )) {
          return prevTasks;
        }
        return [...prevTasks, newTask];
      });
    };

    const handleTaskUpdated = (updatedTask: TaskType) => {
      console.log('[CALENDAR] Task updated event received:', updatedTask.title);
      
      setTasks(prevTasks => {
        const updatedTasks = prevTasks.map(task => {
          // Trova il task by ID o task_id
          const isMatch = (task.id === updatedTask.id) || 
                         (task.task_id === updatedTask.task_id) ||
                         (updatedTask.id && task.task_id === updatedTask.id) ||
                         (updatedTask.task_id && task.id === updatedTask.task_id);
          
          if (isMatch) {
            return { ...task, ...updatedTask };
          }
          return task;
        });
        
        // Filtra i task per rimuovere quelli completati
        const filteredTasks = updatedTasks.filter(task => {
          const keepTask = filterIncompleteTasks([task]).length > 0;
          if (!keepTask) {
            console.log('[CALENDAR] Rimuovendo task completato dalla vista:', task.title);
          }
          return keepTask;
        });
        
        return filteredTasks;
      });
    };

    const handleTaskDeleted = (taskId: string | number) => {
      console.log('[CALENDAR] Task deleted event received:', taskId);
      setTasks(prevTasks => 
        prevTasks.filter(task => 
          task.id !== taskId && task.task_id !== taskId
        )
      );
    };

    // Registra i listeners
    eventEmitter.on(EVENTS.TASK_ADDED, handleTaskAdded);
    eventEmitter.on(EVENTS.TASK_UPDATED, handleTaskUpdated);
    eventEmitter.on(EVENTS.TASK_DELETED, handleTaskDeleted);

    return () => {
      // Rimuovi i listeners
      eventEmitter.off(EVENTS.TASK_ADDED, handleTaskAdded);
      eventEmitter.off(EVENTS.TASK_UPDATED, handleTaskUpdated);
      eventEmitter.off(EVENTS.TASK_DELETED, handleTaskDeleted);
    };
  }, [filterIncompleteTasks]);

  // Carica gli impegni quando il componente si monta
  useEffect(() => {
    fetchTasks();
  }, [fetchTasks]);

  // Aggiorna gli impegni quando la schermata riceve il focus
  useFocusEffect(
    useCallback(() => {
      fetchTasks();
    }, [fetchTasks])
  );

  // Naviga al mese precedente
  const goToPreviousMonth = () => {
    const newDate = dayjs(selectedDate).subtract(1, 'month').format('YYYY-MM-DD');
    setSelectedDate(newDate);
  };
  
  // Naviga al mese successivo
  const goToNextMonth = () => {
    const newDate = dayjs(selectedDate).add(1, 'month').format('YYYY-MM-DD');
    setSelectedDate(newDate);
  };
  
  // Seleziona una data specifica
  const selectDate = (date: string | null) => {
    if (date) {
      setSelectedDate(date);
    }
  };

  // Ottieni gli impegni per la data selezionata
  const getTasksForSelectedDate = () => {
    return tasks.filter(task => {
      // Escludi i task senza data di scadenza
      if (!task.end_time) {
        return false;
      }

      const taskDate = dayjs(task.end_time).format('YYYY-MM-DD');
      return taskDate === selectedDate;
    }).map(task => {
      // Normalizza il task per assicurare che abbia sempre la proprietà `id`
      // Il componente Task usa `task.id` quindi dobbiamo garantire che sia presente
      if (!task.id && task.task_id) {
        return { ...task, id: task.task_id };
      }
      if (task.id && !task.task_id) {
        return { ...task, task_id: task.id };
      }
      return task;
    });
  };

  // Gestisce il completamento di un task
  const handleTaskComplete = async (taskId: number | string) => {
    try {
      await completeTask(taskId);
      setTasks(prev => prev.map(task =>
        (task.id === taskId || task.task_id === taskId)
          ? { ...task, status: "Completato", completed: true }
          : task
      ));
      // Ricarica i task per aggiornare il calendario
      fetchTasks();
    } catch (error) {
      console.error("Errore nel completamento del task:", error);
      Alert.alert(t('calendar.errors.title'), t('calendar.errors.completeFailed'));
    }
  };

  // Gestisce l'annullamento del completamento di un task
  const handleTaskUncomplete = async (taskId: number | string) => {
    try {
      await disCompleteTask(taskId);
      setTasks(prev => prev.map(task =>
        (task.id === taskId || task.task_id === taskId)
          ? { ...task, status: "In sospeso", completed: false }
          : task
      ));
      // Ricarica i task per aggiornare il calendario
      fetchTasks();
    } catch (error) {
      console.error("Errore nell'annullamento del completamento del task:", error);
      Alert.alert(t('calendar.errors.title'), t('calendar.errors.reopenFailed'));
    }
  };

  // Gestisce la modifica di un task
  const handleTaskEdit = async (taskId: number | string, updatedTask: TaskType) => {
    try {
      await updateTask(taskId, updatedTask);
      setTasks(prev => prev.map(task => 
        (task.id === taskId || task.task_id === taskId) 
          ? updatedTask 
          : task
      ));
      // Ricarica i task per aggiornare il calendario
      fetchTasks();
    } catch (error) {
      console.error("Errore nella modifica del task:", error);
      Alert.alert(t('calendar.errors.title'), t('calendar.errors.editFailed'));
    }
  };

  // Gestisce l'eliminazione di un task
  const handleTaskDelete = async (taskId: number | string) => {
    try {
      await deleteTask(taskId);
      setTasks(prev => prev.filter(task => 
        task.id !== taskId && task.task_id !== taskId
      ));
    } catch (error) {
      console.error("Errore nell'eliminazione del task:", error);
      Alert.alert(t('itemDetailModal.error'), t('taskDelete.error'));
    }
  };

  // Gestisce l'apertura del form per aggiungere un task
  const handleAddTask = () => {
    setShowAddTask(true);
  };

  const handleVoiceAddSuccess = () => {
    fetchTasks();
    setTimeout(() => {
      setVoiceAddModalVisible(false);
    }, 1150);
  };

  const renderHeaderActions = () => (
    <View style={styles.headerActionDock}>
      <TouchableOpacity
        style={styles.manualAddButton}
        onPress={handleAddTask}
        activeOpacity={0.82}
        accessibilityRole="button"
        accessibilityLabel={t("tasks.accessibility.addTaskLabel")}
        accessibilityHint={t("tasks.accessibility.addTaskHint")}
      >
        <Ionicons name="create-outline" size={22} color="#000000" />
      </TouchableOpacity>

      <TouchableOpacity
        style={styles.voiceTriggerButton}
        onPress={() => setVoiceAddModalVisible(true)}
        activeOpacity={0.82}
        accessibilityRole="button"
        accessibilityLabel={t("tasks.accessibility.addTaskLabel")}
        accessibilityHint={t("tasks.accessibility.addTaskHint")}
      >
        <Ionicons name="add" size={28} color="#ffffff" />
      </TouchableOpacity>
    </View>
  );

  const renderVoiceAddModal = () => (
    <Modal
      visible={voiceAddModalVisible}
      transparent
      animationType="fade"
      onRequestClose={() => setVoiceAddModalVisible(false)}
    >
      <View style={styles.voiceModalOverlay}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={() => setVoiceAddModalVisible(false)}
        />
        <View style={styles.voiceModalContent} pointerEvents="box-none">
          <QuickVoiceAdd
            model="base"
            variant="fab"
            autoStart
            onSuccess={handleVoiceAddSuccess}
            onCancel={() => setVoiceAddModalVisible(false)}
            containerStyle={styles.voiceAddFab}
          />
        </View>
      </View>
    </Modal>
  );

  // Gestisce la chiusura del form
  const handleCloseAddTask = () => {
    setShowAddTask(false);
  };

  // Gestisce il salvataggio di un nuovo task
  const handleSaveTask = async (
    title: string,
    description: string,
    dueDate: string,
    priority: number,
    categoryNameParam?: string,
    recurrence?: RecurrenceInput,
    durationMinutes?: number | null
  ) => {
    const priorityString = priority === 1 ? "Bassa" : priority === 2 ? "Media" : "Alta";
    const category = categoryNameParam || t('calendar.defaultCategory');
    const newTask = {
      id: Date.now(),
      title: title.trim(),
      description: description || "",
      start_time: dayjs(selectedDate).toISOString(),
      end_time: dueDate ? new Date(dueDate).toISOString() : undefined,
      priority: priorityString,
      status: "In sospeso",
      category_name: category,
      ...(durationMinutes !== undefined && durationMinutes !== null ? { duration_minutes: durationMinutes } : {}),
    };

    if (recurrence) {
      // Task ricorrente: API dedicata e niente lista del giorno (prima la
      // ricorrenza veniva ignorata e nasceva un task singolo)
      try {
        await addTask({ ...newTask, ...recurrenceToTaskFields(recurrence) });
        Alert.alert(t('recurring.messages.created'), t('recurring.messages.createdHint'));
      } catch (error) {
        console.error("Errore creazione task ricorrente nel calendario:", error);
        Alert.alert(t('recurring.messages.error'));
      }
      setShowAddTask(false);
      return;
    }

    try {
      const response = await addTask({ ...newTask, category_name: category });
      if (response && response.status_code && response.task_id && !response.title) {
        const finalTask = { ...newTask, id: response.task_id, task_id: response.task_id, status_code: response.status_code };
        addTaskToList(finalTask, category);
      } else if (response && response.title) {
        addTaskToList(response, category);
      } else {
        addTaskToList(newTask, category);
      }
      setShowAddTask(false);
    } catch (error) {
      console.error("Errore aggiunta task nel calendario:", error);
      addTaskToList(newTask, category);
      Alert.alert(
        t('calendar.errors.warningTitle'),
        t('calendar.errors.localSaveWarning')
      );
      setShowAddTask(false);
    }
  };

  if (isLoading) {
    return (
      <View style={styles.calendarContainer}>
        {/* Griglia del calendario (sempre visibile) */}
        <CalendarGrid
          selectedDate={selectedDate}
          tasks={[]} // Lista vuota durante il caricamento
          onSelectDate={selectDate}
          onPreviousMonth={goToPreviousMonth}
          onNextMonth={goToNextMonth}
        />
        
        {/* Header con effetto di caricamento e indicatore sync */}
        <View style={styles.selectedDateHeader}>
          <View style={styles.titleContainer}>
            <AppText variant="subtitle" weight="300">
              {t('calendar.commitmentsOf')} {dayjs(selectedDate).format('DD')} {t(`calendar.months.${MONTH_KEYS[dayjs(selectedDate).month()]}`)} {dayjs(selectedDate).year()}
            </AppText>
          </View>
          {renderHeaderActions()}
        </View>

        {/* Componente di caricamento */}
        <LoadingState variant="dots" label={t('calendar.loadingEvents')} />
        
        {/* Componente AddTask */}
        <AddTask 
          visible={showAddTask} 
          onClose={handleCloseAddTask}
          onSave={handleSaveTask}
          allowCategorySelection={true}
          categoryName={t('calendar.defaultCategory')}
          initialDate={selectedDate}
        />

        {renderVoiceAddModal()}
      </View>
    );
  }

  return (
    <View style={styles.calendarContainer}>
      {/* Griglia del calendario */}
      <CalendarGrid
        selectedDate={selectedDate}
        tasks={tasks}
        onSelectDate={selectDate}
        onPreviousMonth={goToPreviousMonth}
        onNextMonth={goToNextMonth}
      />
      
      {/* Intestazione con titolo, indicatori sync e pulsante per aggiungere task */}
      <View style={styles.selectedDateHeader}>
        <View style={styles.titleContainer}>
          <AppText variant="subtitle" weight="300">
            {t('calendar.commitmentsOf')} {dayjs(selectedDate).format('DD')} {t(`calendar.months.${MONTH_KEYS[dayjs(selectedDate).month()]}`)} {dayjs(selectedDate).year()}
          </AppText>
          {syncStatus && (syncStatus.isSyncing || syncStatus.pendingChanges > 0) && (
            <View style={styles.syncIndicator}>
              {syncStatus.isSyncing ? (
                <StatusChip
                  label={t('calendar.syncing')}
                  tone="neutral"
                  leftIcon={<ActivityIndicator size="small" color="#666666" />}
                />
              ) : syncStatus.pendingChanges > 0 ? (
                <StatusChip
                  label={String(syncStatus.pendingChanges)}
                  tone="warning"
                  leftIcon={<Ionicons name="sync-outline" size={14} color="#f59e0b" />}
                />
              ) : null}
            </View>
          )}
        </View>
        {renderHeaderActions()}
      </View>

      <ScrollView style={styles.taskList}>
        {getTasksForSelectedDate().length > 0 ? (
          getTasksForSelectedDate().map((task) => (
            <Task
              key={task.task_id || task.id || `task-${sanitizeString(task.title)}-${task.start_time || Date.now()}`}
              task={task}
              onTaskComplete={handleTaskComplete}
              onTaskUncomplete={handleTaskUncomplete}
              onTaskEdit={handleTaskEdit}
              onTaskDelete={handleTaskDelete}
            />
          ))
        ) : (
          <EmptyState
            icon={<Ionicons name="calendar-outline" size={48} color="#cccccc" />}
            title={t('calendar.noEventsForDate')}
            style={styles.noTasksContainer}
          />
        )}
      </ScrollView>

      {renderVoiceAddModal()}

      {/* Componente AddTask con selezione categorie abilitata */}
      <AddTask 
        visible={showAddTask} 
        onClose={handleCloseAddTask}
        onSave={handleSaveTask}
        allowCategorySelection={true}
        categoryName={t('calendar.defaultCategory')}
        initialDate={selectedDate}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  calendarContainer: {
    flex: 1,
    paddingTop: 4,
    paddingHorizontal: 16,
    paddingBottom: 16,
    backgroundColor: "#ffffff",
  },
  selectedDateHeader: {
    marginTop: 4,
    marginBottom: 4,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 5,
    zIndex: 40,
  },
  titleContainer: {
    flex: 1,
    flexDirection: 'column',
    alignItems: 'flex-start',
  },
  syncIndicator: {
    marginTop: 4,
    flexDirection: 'row',
    alignItems: 'center',
  },
  taskList: {
    flex: 1,
    paddingHorizontal: 5,
  },
  noTasksContainer: {
    marginTop: 60,
  },
  headerActionDock: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 10,
    minWidth: 110,
  },
  voiceAddFab: {
    marginTop: 0,
  },
  voiceTriggerButton: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: '#000000',
    justifyContent: 'center',
    alignItems: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 3,
  },
  manualAddButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#ffffff',
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#e1e5e9',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 3,
  },
  voiceModalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(18, 18, 18, 0.18)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  voiceModalContent: {
    minWidth: 292,
    minHeight: 80,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addButton: {
    backgroundColor: "#000000",
    width: 56,
    height: 56,
    borderRadius: 28,
    justifyContent: 'center',
    alignItems: 'center',
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 3,
  },
  addTaskButton: {
    backgroundColor: "#000000",
    paddingHorizontal: 24,
    paddingVertical: 12,
    borderRadius: 25,
    marginTop: 10,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.15,
    shadowRadius: 8,
    elevation: 3,
  },
  addTaskButtonText: {
    color: "#ffffff",
    fontWeight: "500",
    fontSize: 15,
    fontFamily: "System",
  },
});

export default CalendarView;
