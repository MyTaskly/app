import React from 'react';
import { View } from 'react-native';
import { WidgetBubbleProps } from '../types';
import CreationWidgetCard from './CreationWidgetCard';
import { getCreationOutputType, parseToolArgs } from '../utils/creationWidgetUtils';
import VisualizationWidget from './VisualizationWidget';

/**
 * Router component che decide quale widget renderizzare in base al tipo di tool
 */
const WidgetBubble: React.FC<WidgetBubbleProps> = ({ widget, onOpenVisualization, onOpenItemDetail, onTaskPress, onCategoryPress }) => {
  // Lista dei tool di visualizzazione (include anche i tool "get" che recuperano dati)
  const visualizationTools = ['show_tasks_to_user', 'show_categories_to_user', 'show_notes_to_user', 'get_my_categories', 'get_my_tasks', 'get_my_notes'];

  // Se è un tool di visualizzazione (anche in loading)
  const isVisualizationTool = visualizationTools.includes(widget.toolName);

  // Se il widget ha un output di tipo "visualizzazione" O è un tool di visualizzazione in loading
  if (isVisualizationTool ||
      (widget.toolOutput?.type && ['task_list', 'category_list', 'note_list'].includes(widget.toolOutput.type))) {
    return (
      <VisualizationWidget
        widget={widget}
        onOpen={onOpenVisualization}
        onTaskPress={onTaskPress}
        onCategoryPress={onCategoryPress}
      />
    );
  }

  // Handler per aprire dettaglio creazione
  const handleCreationPress = () => {
    if (!widget.toolOutput || widget.status !== 'success') return;

    const output = widget.toolOutput;

    // Parse toolArgs per ottenere i dati originali della richiesta
    const toolArgsData = parseToolArgs(widget.toolArgs);

    // I tool MCP restituiscono solo l'ID dell'elemento creato (task_id / category_id / note_id),
    // senza l'oggetto completo né sempre il campo "type": prima il tap sul widget non faceva nulla
    const outputType = getCreationOutputType(widget);
    const createdTaskId = output.task?.task_id ?? output.task_id;
    const createdCategoryId = output.category?.category_id ?? output.category_id;
    const createdNoteId = output.note?.note_id ?? output.note_id;

    // Determina tipo e item in base al tipo di output
    if (outputType === 'task_created' && createdTaskId) {
      // Per i task, usa onTaskPress per aprire TaskEditModal
      if (onTaskPress) {
        // Converti al formato Task completo per TaskEditModal
        // Usa toolArgs per i dati originali (title, description, etc.)
        const taskForEdit = {
          task_id: createdTaskId,
          id: createdTaskId,
          title: toolArgsData.title || output.task?.title || '',
          description: toolArgsData.description || output.task?.description || '',
          start_time: toolArgsData.start_time || output.task?.start_time || new Date().toISOString(),
          end_time: toolArgsData.end_time || output.task?.end_time || '',
          category_id: output.task?.category_id || 0,
          category_name: output.task?.category_name || output.category_used || toolArgsData.category_name || '',
          priority: toolArgsData.priority || output.task?.priority || 'Media',
          status: output.task?.status || 'In sospeso',
          user_id: 0,
          is_recurring: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        onTaskPress(taskForEdit);
      }
    } else if (outputType === 'category_created' && createdCategoryId) {
      // Per le categorie, usa onCategoryPress per aprire il CategoryMenu
      if (onCategoryPress) {
        // Usa toolArgs per ottenere i dati originali della categoria (come per i task)
        const categoryItem = {
          ...(output.category || {}),
          category_id: createdCategoryId,
          id: createdCategoryId,
          // Usa toolArgsData per name e description, come facciamo per i task
          name: toolArgsData.name || output.category?.name || '',
          description: toolArgsData.description || output.category?.description || '',
          // Assicurati che i campi necessari per CategoryMenu siano presenti
          isOwned: output.category?.isOwned ?? true,
          permissionLevel: output.category?.permissionLevel || "READ_WRITE",
          // Riferimento al widget sorgente per aggiornamento inline dopo modifica
          _sourceWidgetId: widget.id,
        };
        onCategoryPress(categoryItem);
      }
    } else if (outputType === 'note_created' && createdNoteId && onOpenItemDetail) {
      // Assicurati che la nota abbia tutti i campi necessari
      const noteItem = {
        ...(output.note || {}),
        note_id: createdNoteId,
        id: createdNoteId,
        title: output.note?.title || toolArgsData.title || '',
        color: output.note?.color || toolArgsData.color || '#FFEB3B',
      };
      onOpenItemDetail(noteItem, 'note');
    }
  };

  // Altrimenti renderizza il widget di creazione (task_created, category_created, note_created)
  return <CreationWidgetCard widget={widget} onPress={handleCreationPress} />;
};

export default WidgetBubble;
