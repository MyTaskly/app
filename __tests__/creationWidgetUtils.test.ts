import { getCreationOutputType, parseToolArgs } from '../src/components/BotChat/utils/creationWidgetUtils';
import { ToolWidget } from '../src/components/BotChat/types';

const widget = (toolName: string, toolOutput?: any): ToolWidget => ({
  id: 'tool_0',
  toolName,
  status: 'success',
  itemIndex: 0,
  toolOutput,
});

describe('creationWidgetUtils', () => {
  it('infers the creation type from the tool name when the MCP output has none', () => {
    expect(getCreationOutputType(widget('add_task', { success: true, task_id: 5, category_used: 'Lavoro' }))).toBe('task_created');
    expect(getCreationOutputType(widget('create_category', { success: true, category_id: 3 }))).toBe('category_created');
    expect(getCreationOutputType(widget('create_note', { success: true, note_id: 9 }))).toBe('note_created');
    expect(getCreationOutputType(widget('update_task', { success: true }))).toBeUndefined();
  });

  it('prefers the explicit output type', () => {
    expect(getCreationOutputType(widget('add_task', { type: 'task_list' }))).toBe('task_list');
  });

  it('parses tool args given as JSON string or object, ignoring invalid input', () => {
    expect(parseToolArgs('{"title":"Spesa"}')).toEqual({ title: 'Spesa' });
    expect(parseToolArgs({ title: 'Spesa' })).toEqual({ title: 'Spesa' });
    expect(parseToolArgs('not json')).toEqual({});
    expect(parseToolArgs(undefined)).toEqual({});
  });
});
