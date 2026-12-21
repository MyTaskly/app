import React, { useState, useEffect, useMemo, useCallback, useLayoutEffect, useRef } from 'react';
import { View, ScrollView, Alert, TouchableOpacity } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useNavigation } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { styles } from './styles';
import { Task as TaskType, globalTasksRef } from './types';
import eventEmitter, { EVENTS } from '../../utils/eventEmitter';
import { ActiveFilters } from './ActiveFilters';
import { FilterModal } from './FilterModal';
import { filterTasksByDay } from './TaskUtils';
import AddTask from '../Task/AddTask';
import QuickVoiceAdd from '../BotChat/QuickVoiceAdd';
import { recurringTaskService, RecurringTask, buildRecurringTaskPayload } from '../../services/recurringTaskService';
import { LoadingState, EmptyState } from '../UI/foundation';
import { CompletedTasksButton } from './CompletedTasksButton';
import { CompletedTasksModal } from './CompletedTasksModal';

export interface TaskListContainerProps {
  categoryName: string;
  categoryId: string;
  isOwned?: boolean;
  permissionLevel?: "READ_ONLY" | "READ_WRITE";
  Task: React.ComponentType<any>; // Componente Task
  taskService: {
    getTasks: (categoryId: string) => Promise<TaskType[]>;
    addTask: (task: any) => Promise<any>;
    deleteTask: (taskId: number | string) => Promise<void>;
    updateTask: (taskId: number | string, task: any) => Promise<any>;
    completeTask: (taskId: number | string) => Promise<void>;
    disCompleteTask: (taskId: number | string) => Promise<void>;
  };
}

export const TaskListContainer = ({
  categoryName,
  categoryId,
  isOwned = true,
  permissionLevel = "READ_WRITE",
  Task,
  taskService
}: TaskListContainerProps) => {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const [tasks, setTasks] = useState<TaskType[]>([]);
  const [filtroImportanza, setFiltroImportanza] = useState("Tutte");
  const [filtroScadenza, setFiltroScadenza] = useState("Tutte");
  const [ordineScadenza, setOrdineScadenza] = useState("Recente");
  const [isLoading, setIsLoading] = useState(true);
  const [modalVisible, setModalVisible] = useState(false);
  const [formVisible, setFormVisible] = useState(false);
  const [completedTasksModalVisible, setCompletedTasksModalVisible] = useState(false);

  const navigation = useNavigation();

  useLayoutEffect(() => {
    navigation.setOptions({
      title: categoryName,
      headerRight: () => (
        <TouchableOpacity
          style={{ paddingHorizontal: 15, paddingVertical: 8, justifyContent: 'center', alignItems: 'center' }}
          onPress={() => setModalVisible(true)}
        >
          <Ionicons name="options-outline" size={24} color="#666666" />
        </TouchableOpacity>
      ),
    });
  }, [navigation, categoryName]);

  // Initialize the global task adder function
  globalTasksRef.addTask = (newTask: TaskType, category: string) => {
    // Verify that it's a valid task with title
    if (!newTask || !newTask.title) {
      return;
    }
    
    // Ensure it has an ID - use task_id if available (from server response)
    const taskWithId = {
      ...newTask,
      id: newTask.id || newTask.task_id || `temp_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
    };
    
    // Update the local state directly if this is the current category
    if (category === categoryId) {
      setTasks(prevTasks => {
        // Check if task already exists by ID only
        const taskIndex = prevTasks.findIndex(
          task => (task.id && task.id === taskWithId.id) ||
                 (task.task_id && taskWithId.task_id && task.task_id === taskWithId.task_id)
        );

        if (taskIndex >= 0) {
          // Update existing task
          const updatedTasks = [...prevTasks];
          updatedTasks[taskIndex] = taskWithId;
          return updatedTasks;
        }

        // Add new task
        return [...prevTasks, taskWithId];
      });
    }
    
    // Always update the global reference
    if (!globalTasksRef.tasks[category]) {
      globalTasksRef.tasks[category] = [];
    }
    
    // Check if task already exists in global ref by ID only
    const globalTaskIndex = globalTasksRef.tasks[category].findIndex(
      task => (task.id && task.id === taskWithId.id) ||
             (task.task_id && taskWithId.task_id && task.task_id === taskWithId.task_id)
    );

    if (globalTaskIndex >= 0) {
      // Update existing task
      globalTasksRef.tasks[category][globalTaskIndex] = taskWithId;
    } else {
      // Add new task
      globalTasksRef.tasks[category].push(taskWithId);
    }
  };

  // Normalizza un RecurringTask (da /tasks/recurring/) al formato TaskType usato nella lista
  const normalizeRecurringTask = useCallback((rt: RecurringTask): TaskType => ({
    id: `recurring_${rt.id}`,
    task_id: rt.id,
    recurring_task_id: rt.id,
    title: rt.title,
    description: rt.description || '',
    start_time: rt.start_time,
    end_time: rt.next_occurrence || undefined,
    priority: rt.priority,
    status: 'In sospeso',
    category_id: rt.category_id ?? undefined,
    category_name: categoryName,
    is_recurring: true,
    is_active: rt.is_active,
    recurrence_pattern: rt.recurrence_pattern ?? undefined,
    recurrence_interval: rt.interval,
    recurrence_days_of_week: rt.days_of_week ?? undefined,
    // I mensili creati prima del giorno del mese sul server si ripetono nel giorno di inizio
    recurrence_day_of_month:
      rt.day_of_month ?? (rt.recurrence_pattern === 'monthly' ? new Date(rt.start_time).getDate() : undefined),
    recurrence_end_type: rt.end_type,
    recurrence_end_date: rt.end_date ?? undefined,
    recurrence_end_count: rt.end_count ?? undefined,
    next_occurrence: rt.next_occurrence ?? undefined,
    last_completed_at: rt.last_completed_at ?? undefined,
    completed: false,
  }), [categoryName]);

  const fetchTasks = useCallback(async () => {
    try {
      // Fetch task normali e task ricorrenti in parallelo
      const [data, allRecurring] = await Promise.all([
        taskService.getTasks(categoryId),
        recurringTaskService.listRecurringTasks({ activeOnly: false }).catch(() => [] as RecurringTask[]),
      ]);

      // Filtra i task ricorrenti per questa categoria
      const categoryIdNum = parseInt(categoryId);
      const recurringForCategory = allRecurring.filter(rt =>
        rt.category_id != null && rt.category_id === categoryIdNum
      );

      // Normalizza i task normali
      const normalizedRegular = data.map(task => ({
        ...task,
        id: task.id || task.task_id,
        task_id: Number(task.task_id || task.id),
      }));

      // Normalizza i task ricorrenti
      const normalizedRecurring = recurringForCategory.map(normalizeRecurringTask);

      const allTasks = [...normalizedRegular, ...normalizedRecurring];
      setTasks(allTasks);
      globalTasksRef.tasks[categoryName] = allTasks;
      setIsLoading(false);
    } catch (error) {
      console.error("Error fetching tasks:", error);
      setIsLoading(false);
    }
  }, [categoryId, categoryName, taskService, normalizeRecurringTask]);

  useEffect(() => {
    fetchTasks();
  }, [categoryId, fetchTasks]);

  // Ultima versione di fetchTasks per i listener registrati una volta sola
  const fetchTasksRef = useRef(fetchTasks);
  fetchTasksRef.current = fetchTasks;

  // Update global reference when tasks state changes
  useEffect(() => {
    globalTasksRef.tasks[categoryName] = tasks;
  }, [tasks, categoryName]);

  // Setup listeners per aggiornamenti task in tempo reale
  useEffect(() => {
    const handleTaskAdded = (newTask: TaskType) => {
      // Solo aggiorna se il task appartiene a questa categoria (usa category_id se disponibile)
      const taskBelongsToCategory =
        (newTask.category_id && newTask.category_id.toString() === categoryId.toString()) ||
        newTask.category_name === categoryName ||
        newTask.category_name === categoryId;

      if (taskBelongsToCategory) {
        console.log('[TASK_LIST_CONTAINER] Task added event received for category:', categoryName, newTask.title);

        // Normalizza il nuovo task
        const normalizedTask = {
          ...newTask,
          id: newTask.id || newTask.task_id,
          task_id: Number(newTask.task_id || newTask.id)
        };

        setTasks(prevTasks => {
          // Evita duplicati
          const taskId = normalizedTask.task_id || normalizedTask.id;
          if (taskId && prevTasks.some(task =>
            (task.id === taskId) || (task.task_id === taskId)
          )) {
            return prevTasks;
          }
          return [...prevTasks, normalizedTask];
        });
      }
    };

    const handleTaskUpdated = (updatedTask: TaskType) => {
      console.log('[TASK_LIST_CONTAINER] Task updated event received for category:', categoryName);

      // Normalizza il task aggiornato
      const normalizedUpdatedTask = {
        ...updatedTask,
        id: updatedTask.id || updatedTask.task_id,
        task_id: Number(updatedTask.task_id || updatedTask.id)
      };

      console.log('[TASK_LIST_CONTAINER] Updated task:', {
        title: normalizedUpdatedTask.title,
        id: normalizedUpdatedTask.id,
        task_id: normalizedUpdatedTask.task_id,
        status: normalizedUpdatedTask.status,
        category: normalizedUpdatedTask.category_name
      });

      setTasks(prevTasks => {
        console.log(`[TASK_LIST_CONTAINER] Stato precedente: ${prevTasks.length} task`);
        prevTasks.forEach((t, i) => {
          console.log(`[TASK_LIST_CONTAINER] Task ${i+1}: "${t.title}" (id:${t.id}, task_id:${t.task_id}, status:${t.status})`);
        });

        const updatedTaskId = normalizedUpdatedTask.task_id || normalizedUpdatedTask.id;

        let foundMatch = false;
        const newTasks = prevTasks.map(task => {
          // Match solo se abbiamo un ID valido e corrisponde
          const taskId = task.task_id || task.id;
          const isMatch = updatedTaskId && taskId && taskId === updatedTaskId;

          if (isMatch) {
            foundMatch = true;
            console.log(`[TASK_LIST_CONTAINER] ✅ Match trovato: "${task.title}" -> aggiornato a status "${normalizedUpdatedTask.status}"`);

            // Merge preservando id e task_id dal task originale se mancanti nell'update
            return {
              ...task,
              ...normalizedUpdatedTask,
              id: normalizedUpdatedTask.id || task.id,
              task_id: normalizedUpdatedTask.task_id || task.task_id
            };
          }
          return task;
        });

        if (!foundMatch) {
          console.log('[TASK_LIST_CONTAINER] ⚠️ Nessun match trovato per il task aggiornato!');
        }

        console.log(`[TASK_LIST_CONTAINER] Nuovo stato: ${newTasks.length} task`);
        newTasks.forEach((t, i) => {
          console.log(`[TASK_LIST_CONTAINER] Nuovo Task ${i+1}: "${t.title}" (id:${t.id}, task_id:${t.task_id}, status:${t.status})`);
        });

        // Se il task è stato spostato fuori da questa categoria, rimuovilo
        if (normalizedUpdatedTask.category_name &&
            normalizedUpdatedTask.category_name !== categoryName &&
            normalizedUpdatedTask.category_name !== categoryId) {
          console.log('[TASK_LIST_CONTAINER] Task spostato fuori dalla categoria, rimozione...');
          const taskIdToRemove = normalizedUpdatedTask.task_id || normalizedUpdatedTask.id;
          return newTasks.filter(task => {
            const currentTaskId = task.task_id || task.id;
            return currentTaskId !== taskIdToRemove;
          });
        }

        return newTasks;
      });
    };

    const handleTaskDeleted = (taskId: string | number) => {
      console.log('[TASK_LIST_CONTAINER] Task deleted event received for category:', categoryName, taskId);
      setTasks(prevTasks => 
        prevTasks.filter(task => 
          task.id !== taskId && task.task_id !== taskId
        )
      );
    };

    // Task ricorrenti creati altrove (calendario, card della categoria): si
    // ricarica la lista, che li prende da /tasks/recurring/
    const handleRecurringChanged = () => {
      fetchTasksRef.current();
    };

    // Registra i listeners
    eventEmitter.on(EVENTS.TASK_ADDED, handleTaskAdded);
    eventEmitter.on(EVENTS.TASK_UPDATED, handleTaskUpdated);
    eventEmitter.on(EVENTS.TASK_DELETED, handleTaskDeleted);
    eventEmitter.on(EVENTS.RECURRING_TASKS_CHANGED, handleRecurringChanged);

    return () => {
      // Rimuovi i listeners
      eventEmitter.off(EVENTS.TASK_ADDED, handleTaskAdded);
      eventEmitter.off(EVENTS.TASK_UPDATED, handleTaskUpdated);
      eventEmitter.off(EVENTS.TASK_DELETED, handleTaskDeleted);
      eventEmitter.off(EVENTS.RECURRING_TASKS_CHANGED, handleRecurringChanged);
    };
  }, [categoryName, categoryId]);

  // Separiamo i task in completati e non completati
  const completedTasks = useMemo(() => {
    const filtered = tasks.filter(task => task.status === "Completato");
    console.log('[TASK_LIST_CONTAINER] completedTasks calcolati:', {
      totalTasks: tasks.length,
      completedCount: filtered.length,
      completedTasks: filtered.map(t => ({ id: t.id, title: t.title, status: t.status }))
    });
    return filtered;
  }, [tasks]);
  
  const incompleteTasks = useMemo(() => {
    return tasks.filter(task => task.status !== "Completato");
  }, [tasks]);

  // Funzione per applicare i filtri e ordinare solo sui task non completati
  const listaFiltrata = useMemo(() => {
    // Prima filtra per importanza
    let filteredTasks = incompleteTasks.filter((task) => {
      const matchesImportanza =
        filtroImportanza === "Tutte" ||
        (filtroImportanza === "Alta" && task.priority === "Alta") ||
        (filtroImportanza === "Media" && task.priority === "Media") ||
        (filtroImportanza === "Bassa" && task.priority === "Bassa");
      
      return matchesImportanza;
    });
    
    // Poi applica il filtro per data
    if (filtroScadenza !== "Tutte") {
      filteredTasks = filterTasksByDay(filteredTasks, filtroScadenza);
    }
    
    // Infine ordina
    return filteredTasks.sort((a, b) => {
      // I task senza scadenza vanno sempre in fondo
      if (!a.end_time && !b.end_time) return 0;
      if (!a.end_time) return 1;
      if (!b.end_time) return -1;
      
      if (ordineScadenza === "Recente") {
        return new Date(b.end_time).getTime() - new Date(a.end_time).getTime();
      } else {
        return new Date(a.end_time).getTime() - new Date(b.end_time).getTime();
      }
    });
  }, [incompleteTasks, filtroImportanza, filtroScadenza, ordineScadenza]);

  const handleAddTask = async (
    title: string,
    description: string,
    dueDate: string,
    priority: number,
    categoryName?: string,
    recurrence?: any,
    durationMinutes?: number | null
  ) => {
    const priorityString = priority === 1 ? "Bassa" : priority === 2 ? "Media" : "Alta";

    try {
      if (recurrence) {
        // Task ricorrente → endpoint dedicato POST /tasks/recurring/
        const payload = buildRecurringTaskPayload({
          title,
          description,
          dueDate,
          priority: priorityString,
          categoryId: parseInt(categoryId as string) || null,
          recurrence,
        });
        await recurringTaskService.createRecurringTask(payload);
        fetchTasks();
        return;
      }

      // Task normale → endpoint standard POST /tasks/
      const taskData: any = {
        title,
        description: description || "",
        start_time: dueDate ? new Date(dueDate).toISOString() : new Date().toISOString(),
        end_time: dueDate ? new Date(dueDate).toISOString() : undefined,
        priority: priorityString,
        category_id: parseInt(categoryId as string) || 0,
        category_name: categoryName,
        status: "In sospeso",
      };

      if (durationMinutes !== undefined && durationMinutes !== null) {
        taskData.duration_minutes = durationMinutes;
      }

      const result = await taskService.addTask(taskData);
      if (result) {
        fetchTasks();
      }
    } catch (error) {
      console.error("Error creating task:", error);
      Alert.alert(
        t('error') || "Error",
        t('recurring.taskError') || "An error occurred while creating the task"
      );
    }
  };

  // I task ricorrenti (da /tasks/recurring/) hanno id "recurring_<id>" e vanno gestiti con
  // recurringTaskService: prima finivano nei metodi dei task normali (DELETE /tasks/recurring_5
  // -> errore 422, completamento -> "Task non trovato nella cache", modifica mai salvata)
  const getRecurringTaskId = (taskId: number | string): number | null => {
    if (typeof taskId === 'string' && taskId.startsWith('recurring_')) {
      const parsed = parseInt(taskId.slice('recurring_'.length), 10);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  };

  // Funzione per gestire l'eliminazione del task
  const handleTaskDelete = async (taskId: number | string) => {
    const recurringId = getRecurringTaskId(taskId);
    try {
      // Aggiorniamo subito la lista locale per un feedback immediato
      setTasks(prevTasks => prevTasks.filter(task =>
        task.id !== taskId && task.task_id !== taskId
      ));

      // Aggiorniamo anche la referenza globale
      if (globalTasksRef.tasks[categoryName]) {
        globalTasksRef.tasks[categoryName] = globalTasksRef.tasks[categoryName].filter(
          task => task.id !== taskId && task.task_id !== taskId
        );
      }

      // Inviamo la richiesta di eliminazione al server in background
      if (recurringId !== null) {
        await recurringTaskService.deleteRecurringTask(recurringId);
        return;
      }
      await taskService.deleteTask(taskId);
    } catch (error) {
      console.error("Errore nell'eliminazione del task:", error);
      if (recurringId !== null) {
        // Ripristina la lista reale (il task ricorrente non è stato eliminato)
        fetchTasks();
      }
      // Informiamo l'utente dell'errore ma non ripristiniamo il task
      Alert.alert(
        "Avviso",
        "Il task è stato rimosso localmente, ma c'è stato un errore durante l'eliminazione dal server."
      );
    }
  };

  // Funzione per gestire la modifica del task
  const handleTaskEdit = async (taskId: number | string, updatedTaskData: TaskType) => {
    try {
      const recurringId = getRecurringTaskId(taskId);
      if (recurringId !== null) {
        await recurringTaskService.updateRecurringTask(recurringId, {
          title: updatedTaskData.title,
          description: updatedTaskData.description ?? null,
          priority: updatedTaskData.priority as any,
          ...(updatedTaskData.recurrence_pattern ? { recurrence_pattern: updatedTaskData.recurrence_pattern as any } : {}),
          ...(updatedTaskData.recurrence_interval ? { interval: updatedTaskData.recurrence_interval } : {}),
          ...(updatedTaskData.recurrence_days_of_week ? { days_of_week: updatedTaskData.recurrence_days_of_week } : {}),
          ...(updatedTaskData.recurrence_pattern === 'monthly' && updatedTaskData.recurrence_day_of_month
            ? { day_of_month: updatedTaskData.recurrence_day_of_month }
            : {}),
          ...(updatedTaskData.recurrence_end_type ? { end_type: updatedTaskData.recurrence_end_type as any } : {}),
          ...(updatedTaskData.recurrence_end_date ? { end_date: updatedTaskData.recurrence_end_date } : {}),
          ...(updatedTaskData.recurrence_end_count ? { end_count: updatedTaskData.recurrence_end_count } : {}),
        });
        fetchTasks();
        return;
      }

      // Prepara il task aggiornato mantenendo l'ID originale
      const taskToUpdate = {
        ...updatedTaskData,
        id: taskId
      };
      
      // Usa lo stesso meccanismo di addTask per aggiornare il task localmente
      globalTasksRef.addTask(taskToUpdate, categoryName);
      
      // Inviamo la richiesta di aggiornamento al server
      const response = await taskService.updateTask(taskId, updatedTaskData);
      
      // Se la risposta contiene dati aggiornati dal server, aggiorniamo lo stato con quei dati
      if (response && response.task_id) {
        const serverUpdatedTask = {
          ...response,
          id: taskId  // Mantieni l'ID originale per coerenza
        };
        
        // Aggiorna nuovamente con i dati del server
        globalTasksRef.addTask(serverUpdatedTask, categoryName);
      }
    } catch (error) {
      console.error("Errore nell'aggiornamento del task:", error);
      
      // Mostra un avviso all'utente
      Alert.alert(
        "Errore di aggiornamento",
        "Si è verificato un problema durante l'aggiornamento del task. I dati potrebbero non essere sincronizzati con il server.",
        [{ text: "OK" }]
      );
      
      // Ricarica i dati dal server per mantenere la coerenza
      fetchTasks();
    }
  };

  // Funzione per aprire il form di aggiunta task
  const toggleForm = () => {
    setFormVisible(true);
  };

  // Funzione per chiudere il form di aggiunta task
  const handleCloseForm = () => {
    setFormVisible(false);
  };

  // Gestisce il toggle del completamento dei task
  const handleTaskComplete = async (taskId: number | string) => {
    try {
      const recurringId = getRecurringTaskId(taskId);
      if (recurringId !== null) {
        // Completa l'occorrenza corrente: il server calcola la prossima scadenza
        await recurringTaskService.completeRecurringTask(recurringId);
        fetchTasks();
        return;
      }
      await taskService.completeTask(taskId);
      // L'aggiornamento dello stato avverrà tramite l'evento TASK_UPDATED emesso dal servizio
    } catch (error) {
      console.error("Errore durante il completamento del task:", error);
      Alert.alert("Errore", "Impossibile completare il task. Riprova.");
    }
  };

  // Gestisce il ripristino di un task completato
  const handleTaskUncomplete = async (taskId: number | string) => {
    try {
      await taskService.disCompleteTask(taskId);
      // L'aggiornamento dello stato avverrà tramite l'evento TASK_UPDATED emesso dal servizio
    } catch (error) {
      console.error("Errore durante la riapertura del task:", error);
      Alert.alert("Errore", "Impossibile riaprire il task. Riprova.");
    }
  };

  // Funzione per eliminare tutti i task completati
  const handleDeleteAllCompleted = async () => {
    try {
      // Elimina tutti i task completati in parallelo
      await Promise.all(
        completedTasks.map(task => taskService.deleteTask(task.id || task.task_id))
      );

      // Aggiorna lo stato locale
      setTasks(prevTasks =>
        prevTasks.filter(task => task.status !== "Completato")
      );

      // Aggiorna la referenza globale
      if (globalTasksRef.tasks[categoryName]) {
        globalTasksRef.tasks[categoryName] = globalTasksRef.tasks[categoryName].filter(
          task => task.status !== "Completato"
        );
      }
    } catch (error) {
      console.error("Errore nell'eliminazione dei task completati:", error);
      Alert.alert(t('itemDetailModal.error'), t('taskDelete.deleteAllCompletedError'));
    }
  };

  return (
    <View style={styles.container}>
      {isLoading ? (
        <LoadingState variant="dots" />
      ) : (
        <ScrollView style={styles.scrollContainer}>
          {/* Modal dei filtri */}
          <FilterModal 
            visible={modalVisible}
            onClose={() => setModalVisible(false)}
            filtroImportanza={filtroImportanza}
            setFiltroImportanza={setFiltroImportanza}
            filtroScadenza={filtroScadenza}
            setFiltroScadenza={setFiltroScadenza}
            ordineScadenza={ordineScadenza}
            setOrdineScadenza={setOrdineScadenza}
          />

          {/* Sezione task non completati (senza contenitore collapsabile) */}
          <View style={{ marginTop: 8, marginBottom: 20 }}>
            
            {/* Visualizzazione filtri attivi (spostata sotto il titolo "Da fare") */}
            <ActiveFilters 
              importanceFilter={filtroImportanza}
              deadlineFilter={filtroScadenza}
              onClearImportanceFilter={() => setFiltroImportanza("Tutte")}
              onClearDeadlineFilter={() => setFiltroScadenza("Tutte")}
            />

            {listaFiltrata.length > 0 ? (
              <>
                {listaFiltrata.map((item, index) => {
                const taskId = item.id || item.task_id || `fallback_${Date.now()}_${index}_${Math.random().toString(36).substr(2, 9)}`;
                return (
                  <Task
                    key={`task-${taskId}`}
                    task={{
                      ...item,
                      id: taskId,
                      start_time: item.start_time || new Date().toISOString(),
                      status: item.status || "In sospeso",
                      completed: item.completed || false
                    }}
                    onTaskComplete={handleTaskComplete}
                    onTaskDelete={handleTaskDelete}
                    onTaskEdit={handleTaskEdit}
                    onTaskUncomplete={handleTaskUncomplete}
                    isOwned={isOwned}
                    permissionLevel={permissionLevel}
                  />
                );
              })}
              </>
            ) : (
              <EmptyState
                icon={<Ionicons name="clipboard-outline" size={48} color="#cccccc" />}
                title={t('taskList.sections.emptyTodo') || 'Nessun task da fare'}
              />
            )}
          </View>

          {/* Spazio per i pulsanti */}
          <View style={{ height: 100 }} />
        </ScrollView>
      )}

      {/* Bottone task completati */}
      <CompletedTasksButton
        count={completedTasks.length}
        onPress={() => {
          console.log('[TASK_LIST_CONTAINER] Bottone task completati premuto, completedTasks:', completedTasks);
          setCompletedTasksModalVisible(true);
        }}
      />

      {/* Modal task completati */}
      <CompletedTasksModal
        visible={completedTasksModalVisible}
        onClose={() => setCompletedTasksModalVisible(false)}
        tasks={completedTasks}
        renderTask={(item, index) => {
          const taskId = item.id || item.task_id || `completed_fallback_${Date.now()}_${index}_${Math.random().toString(36).substr(2, 9)}`;
          return (
            <Task
              key={`completed-task-${taskId}`}
              task={{
                ...item,
                id: taskId,
                start_time: item.start_time || new Date().toISOString(),
                status: "Completato",
                completed: true
              }}
              onTaskDelete={handleTaskDelete}
              onTaskEdit={handleTaskEdit}
              onTaskUncomplete={handleTaskUncomplete}
              isOwned={isOwned}
              permissionLevel={permissionLevel}
            />
          );
        }}
        onDeleteAll={handleDeleteAllCompleted}
      />

      <View
        pointerEvents="box-none"
        style={[styles.voiceAddDock, { bottom: 20 + insets.bottom }]}
      >
        <TouchableOpacity
          style={styles.manualAddButton}
          onPress={toggleForm}
          activeOpacity={0.82}
          accessibilityRole="button"
          accessibilityLabel={t("tasks.accessibility.addTaskLabel")}
          accessibilityHint={t("tasks.accessibility.addTaskHint")}
        >
          <Ionicons name="create-outline" size={22} color="#000000" />
        </TouchableOpacity>

        <QuickVoiceAdd
          model="base"
          variant="fab"
          disabled={!isOwned && permissionLevel === "READ_ONLY"}
          onSuccess={fetchTasks}
          containerStyle={styles.voiceAddFab}
        />
      </View>
      
      <AddTask 
        visible={formVisible} 
        onClose={handleCloseForm} 
        onSave={handleAddTask}
        categoryName={categoryName}
      />
    </View>
  );
};
