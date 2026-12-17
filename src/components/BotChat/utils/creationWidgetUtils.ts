import { ToolOutputData, ToolWidget } from '../types';

// I tool MCP di creazione non sempre includono "type" e l'oggetto creato nell'output
// (es. add_task restituisce solo { success, task_id, category_used }, create_category
// { success, type, category_id }): il tipo viene quindi dedotto anche dal nome del tool.
const CREATION_TYPE_BY_TOOL: Record<string, ToolOutputData['type']> = {
  add_task: 'task_created',
  create_category: 'category_created',
  create_note: 'note_created',
};

/** Tipo di creazione del widget: dall'output se presente, altrimenti dal nome del tool */
export function getCreationOutputType(widget: ToolWidget): ToolOutputData['type'] | undefined {
  return widget.toolOutput?.type || CREATION_TYPE_BY_TOOL[widget.toolName];
}

/** Argomenti del tool come oggetto (toolArgs può essere una stringa JSON o già un oggetto) */
export function parseToolArgs(toolArgs: unknown): Record<string, any> {
  if (!toolArgs) return {};
  if (typeof toolArgs === 'object') return toolArgs as Record<string, any>;
  try {
    const parsed = JSON.parse(String(toolArgs));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}
