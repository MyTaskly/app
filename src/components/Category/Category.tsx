import React, { useState, useEffect, useCallback } from "react";
import { Alert } from "react-native";
import { getTasks, Task, addTask, deleteCategory, updateCategory } from '../../services/taskService';
import CategoryCard from './CategoryCard';
import CategoryMenu from './CategoryMenu';
import EditCategoryModal from './EditCategoryModal';
import DeleteCategoryModal from './DeleteCategoryModal';
import AddTask from "../Task/AddTask";
import ShareCategoryDialog from './ShareCategoryDialog';
import ManageCategoryShares from './ManageCategoryShares';
import eventEmitter, { emitCategoryDeleted, emitCategoryUpdated, emitTaskAdded , EVENTS } from '../../utils/eventEmitter';
import { recurrenceToTaskFields, RecurrenceInput } from '../../services/recurringTaskService';
import GoogleCalendarService from '../../services/googleCalendarService';
import { useTranslation } from "react-i18next";


export interface CategoryProps {
  title: string;
  description?: string;
  imageUrl?: string;
  taskCount?: number;
  categoryId?: string | number;
  isShared?: boolean;
  isOwned?: boolean;
  ownerName?: string; // Nome del proprietario (per categorie condivise)
  permissionLevel?: "READ_ONLY" | "READ_WRITE";
  onDelete?: () => void;
  onEdit?: () => void;
  onPressCategory?: () => void;
}

const Category: React.FC<CategoryProps> = ({
  title,
  description = "",
  imageUrl,
  taskCount = 0,
  categoryId,
  isShared = false,
  isOwned = true,
  ownerName,
  permissionLevel = "READ_WRITE",
  onDelete,
  onEdit,
  onPressCategory
}) => {
  const { t } = useTranslation();
  const [showMenu, setShowMenu] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [isCalendarConnected, setIsCalendarConnected] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editName, setEditName] = useState(title);
  const [editDescription, setEditDescription] = useState(description);
  const [actualTaskCount, setActualTaskCount] = useState(taskCount);
  const [isLoading, setIsLoading] = useState(true);
  const [showAddTask, setShowAddTask] = useState(false);
  const [showShareDialog, setShowShareDialog] = useState(false);
  const [showManageShares, setShowManageShares] = useState(false);

  // Funzione per recuperare il conteggio dei task
  const fetchTaskCount = useCallback(async () => {
    try {
      setIsLoading(true);
      console.log(`[CATEGORY] Caricamento task per categoria: "${title}" (ID: ${categoryId})`);

      // Usa categoryId se disponibile, altrimenti fallback su title
      const categoryIdentifier = categoryId || title;
      const tasksData = await getTasks(categoryIdentifier);
      console.log(`[CATEGORY] Task ricevuti per "${title}":`, tasksData);
      
      if (!Array.isArray(tasksData)) {
        console.warn(`[CATEGORY] I dati ricevuti per "${title}" non sono un array:`, tasksData);
        setActualTaskCount(0);
        return;
      }
      
      // Log di tutti i task ricevuti
      tasksData.forEach((task: Task, index: number) => {
        console.log(`[CATEGORY] Task ricevuto ${index + 1} per "${title}": titolo="${task.title}", status="${task.status}"`);
      });
      
      // Filtrare i task per quelli non completati (status più permissivo)
      const incompleteTasks = tasksData.filter((task: Task) => {
        const status = task.status?.toLowerCase() || '';
        const isIncomplete = status !== "completato" && status !== "completed" && status !== "archiviato" && status !== "archived";
        console.log(`[CATEGORY] Filtro task "${task.title}": status="${status}", incluso=${isIncomplete}`);
        return isIncomplete;
      });
      
      console.log(`[CATEGORY] Task non completati per "${title}":`, incompleteTasks.length, 'di', tasksData.length);
      setActualTaskCount(incompleteTasks.length);
    } catch (error) {
      console.error(`[CATEGORY] Errore durante il recupero dei task per "${title}":`, error);
      setActualTaskCount(0);
    } finally {
      setIsLoading(false);
    }
  }, [title, categoryId]);

  // Carica il conteggio dei task all'inizializzazione del componente
  useEffect(() => {
    fetchTaskCount();
  }, [title, categoryId, fetchTaskCount]);

  // Setup listeners per aggiornamenti task count in tempo reale
  useEffect(() => {
    const handleTaskAdded = (newTask: Task) => {
      // Solo aggiorna se il task appartiene a questa categoria
      if (newTask.category_name === title) {
        console.log('[CATEGORY] Task added event received for category:', title, newTask.title);
        setActualTaskCount(prevCount => prevCount + 1);
      }
    };

    const handleTaskUpdated = (updatedTask: Task) => {
      // Ricarica il count per gestire cambi di categoria
      fetchTaskCount();
    };

    const handleTaskDeleted = (taskId: string | number) => {
      // Ricarica il count dopo eliminazione
      fetchTaskCount();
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
  }, [title, fetchTaskCount]);

  const handleLongPress = () => {
    setShowMenu(true);
  };
  
  const closeMenu = () => {
    setShowMenu(false);
  };

  const handleDelete = async () => {
    // Only owners can delete
    if (!isOwned) {
      Alert.alert(
        t("categories.permissions.denied"),
        t("categories.permissions.ownerOnlyDelete")
      );
      closeMenu();
      return;
    }

    // Controlla se Google Calendar è connesso
    try {
      const calendarService = GoogleCalendarService.getInstance();
      const statusResult = await calendarService.getSyncStatus();
      setIsCalendarConnected(
        statusResult.success && statusResult.data?.google_calendar_connected === true
      );
    } catch {
      setIsCalendarConnected(false);
    }

    closeMenu();
    setShowDeleteModal(true);
  };

  const handleConfirmDelete = async (deleteFromCalendar: boolean) => {
    setIsDeleting(true);
    try {
      await deleteCategory(categoryId || title, title, deleteFromCalendar);

      setShowDeleteModal(false);

      // Emetti un evento per notificare l'eliminazione della categoria
      emitCategoryDeleted(title);

      if (onDelete) {
        onDelete();
      }
    } catch (error) {
      console.error("Errore durante l'eliminazione della categoria:", error);
      setShowDeleteModal(false);
      Alert.alert(t("categories.delete.error"), t("categories.delete.failed"));
    } finally {
      setIsDeleting(false);
    }
  };

  const handleCancelDelete = () => {
    if (!isDeleting) {
      setShowDeleteModal(false);
    }
  };

  const handleEdit = () => {
    // Check permissions - owners and READ_WRITE users can edit
    if (!isOwned && permissionLevel === "READ_ONLY") {
      Alert.alert(
        t("categories.permissions.denied"),
        t("categories.permissions.readOnly")
      );
      closeMenu();
      return;
    }

    closeMenu();
    setEditName(title);
    setEditDescription(description);
    setShowEditModal(true);
  };

  const handleSaveEdit = async () => {
    if (!editName.trim()) {
      Alert.alert(t("categories.update.error"), t("categories.update.emptyTitle"));
      return;
    }

    setIsEditing(true);
    try {
      await updateCategory(categoryId || title, {
        name: editName.trim(),
        description: editDescription.trim()
      });

      // Emetti un evento per notificare la modifica della categoria
      emitCategoryUpdated({
        name: editName.trim(),
        description: editDescription.trim(),
        oldName: title
      });

      setShowEditModal(false);
      if (onEdit) {
        onEdit();
      }
    } catch (error) {
      console.error("Errore durante l'aggiornamento della categoria:", error);
      Alert.alert(t("categories.update.error"), t("categories.update.failed"));
    } finally {
      setIsEditing(false);
    }
  };

  const handleCancelEdit = () => {
    setShowEditModal(false);
    setEditName(title);
    setEditDescription(description);
  };

  const handleShare = () => {
    closeMenu();
    if (isOwned) {
      // Se è proprietario, mostra il dialogo per condividere
      setShowShareDialog(true);
    } else {
      Alert.alert(
        t("categories.shared.title"),
        t("categories.shared.info", {
          permission: t(`categories.shared.permissions.${permissionLevel}`)
        })
      );
    }
  };

  const handleManageShares = () => {
    closeMenu();
    if (!categoryId) {
      Alert.alert(t("categories.shared.idError"), t("categories.shared.noId"));
      return;
    }
    setShowManageShares(true);
  };

  const handleShareSuccess = (message: string) => {
    Alert.alert(t("categories.shared.success"), message);
  };

  const handleAddTask = () => {
    // Check permissions before allowing task creation
    if (!isOwned && permissionLevel === "READ_ONLY") {
      Alert.alert(
        t("categories.permissions.denied"),
        t("categories.permissions.readOnlyAdd")
      );
      return;
    }
    setShowAddTask(true);
  };

  // Il primo parametro si chiamava "t" e nascondeva la funzione di traduzione:
  // t("categories.task.status") lanciava un TypeError e ogni task aggiunto dalla
  // card della categoria falliva
  const handleTaskAdded = (
    taskTitle: string,
    description: string,
    dueDate: string,
    priority: number,
    recurrence?: RecurrenceInput,
    durationMinutes?: number | null
  ) => {
    const d: any = {
      title: taskTitle,
      description: description || "", // Assicurarsi che description non sia mai null
      end_time: dueDate,
      start_time: new Date().toISOString(),
      priority: priority,
      category_name: title,
      // Valore del server, non tradotto ("Pending" in inglese non è uno stato valido)
      status: "In sospeso",
      user: ""  // Campo richiesto dal server
    };
    if (categoryId) {
      d.category_id = categoryId;
    }
    if (durationMinutes !== undefined && durationMinutes !== null) {
      d.duration_minutes = durationMinutes;
    }
    if (recurrence) {
      Object.assign(d, recurrenceToTaskFields(recurrence));
    }
    console.log("Nuovo task:", d);
    addTask(d).then((addedTask: any) => {
      // Emetti un evento per notificare l'aggiunta di un nuovo task (i ricorrenti
      // aggiornano le liste con RECURRING_TASKS_CHANGED, emesso da addTask)
      if (!addedTask?.is_recurring) {
        emitTaskAdded(addedTask || d);
      }

      fetchTaskCount();
      setShowAddTask(false);
    }).catch(error => {
      console.error("Errore durante l'aggiunta del task:", error);
      Alert.alert(t("categories.task.error"), t("categories.task.addFailed"));
    });
  };
  
  return (
    <>
      <CategoryCard
        title={title}
        categoryId={categoryId}
        imageUrl={imageUrl}
        taskCount={actualTaskCount}
        isLoading={isLoading}
        isShared={isShared}
        isOwned={isOwned}
        ownerName={ownerName}
        permissionLevel={permissionLevel}
        onAddTask={handleAddTask}
        onLongPress={handleLongPress}
        onPressCategory={onPressCategory}
      />

      <CategoryMenu
        visible={showMenu}
        onClose={closeMenu}
        onEdit={handleEdit}
        onDelete={handleDelete}
        onShare={handleShare}
        onManageShares={handleManageShares}
        isDeleting={isDeleting}
        isOwned={isOwned}
        permissionLevel={permissionLevel}
      />

      <EditCategoryModal
        visible={showEditModal}
        onClose={handleCancelEdit}
        onSave={handleSaveEdit}
        title={editName}
        description={editDescription}
        onTitleChange={setEditName}
        onDescriptionChange={setEditDescription}
        isEditing={isEditing}
      />

      <DeleteCategoryModal
        visible={showDeleteModal}
        categoryName={title}
        isCalendarConnected={isCalendarConnected}
        isDeleting={isDeleting}
        onCancel={handleCancelDelete}
        onConfirm={handleConfirmDelete}
      />

      {categoryId && (
        <>
          <ShareCategoryDialog
            visible={showShareDialog}
            categoryId={Number(categoryId)}
            categoryName={title}
            onClose={() => setShowShareDialog(false)}
            onSuccess={handleShareSuccess}
          />

          <ManageCategoryShares
            visible={showManageShares}
            categoryId={Number(categoryId)}
            categoryName={title}
            isOwner={isOwned}
            onClose={() => setShowManageShares(false)}
            onAddPerson={() => {
              setShowManageShares(false);
              setShowShareDialog(true);
            }}
          />
        </>
      )}

      <AddTask
        visible={showAddTask}
        onClose={() => setShowAddTask(false)}
        onSave={(taskTitle, d, dueDate, p, _categoryName, recurrence, durationMinutes) =>
          handleTaskAdded(taskTitle, d, dueDate, p, recurrence, durationMinutes)
        }
        categoryName={title}
      />
    </>
  );
};

export default Category;
