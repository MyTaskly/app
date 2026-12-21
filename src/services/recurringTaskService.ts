import axiosInstance from './axiosInstance';
import { getDeviceTimezone } from '../utils/deviceTimezone';

// ── Types ──────────────────────────────────────────────────────────────────

export type RecurrencePattern = 'daily' | 'weekly' | 'monthly';
export type EndType = 'never' | 'after_count' | 'on_date';
export type Priority = 'Bassa' | 'Media' | 'Alta';

export interface RecurringTask {
  id: number;
  user_id: number;
  category_id: number | null;
  title: string;
  description: string | null;
  start_time: string;
  priority: Priority;
  interval_minutes: number | null;
  recurrence_pattern: RecurrencePattern | null;
  interval: number;
  days_of_week: number[] | null;
  /** Solo monthly: giorno del mese (1-31, nei mesi più corti l'ultimo giorno). */
  day_of_month: number | null;
  /** Fuso IANA in cui il server calcola giorni e orari; null nei task più vecchi (fuso dell'utente). */
  timezone: string | null;
  end_type: EndType;
  end_date: string | null;
  end_count: number | null;
  occurrence_count: number;
  next_occurrence: string | null;
  last_completed_at: string | null;
  is_active: boolean;
  google_calendar_event_id: string | null;
  extra_config: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

export interface CreateRecurringTaskPayload {
  title: string;
  description?: string | null;
  start_time: string;
  priority?: Priority;
  category_id?: number | null;
  // Use exactly ONE of the two below:
  interval_minutes?: number;
  recurrence_pattern?: RecurrencePattern;
  interval?: number;
  days_of_week?: number[];
  day_of_month?: number | null;
  /** Fuso IANA del task: se manca si usa quello del dispositivo. */
  timezone?: string | null;
  end_type?: EndType;
  end_count?: number | null;
  end_date?: string | null;
  extra_config?: Record<string, unknown> | null;
}

export interface UpdateRecurringTaskPayload {
  title?: string;
  description?: string | null;
  start_time?: string;
  priority?: Priority;
  category_id?: number | null;
  interval_minutes?: number | null;
  recurrence_pattern?: RecurrencePattern | null;
  interval?: number;
  days_of_week?: number[] | null;
  day_of_month?: number | null;
  timezone?: string | null;
  end_type?: EndType;
  end_count?: number | null;
  end_date?: string | null;
  is_active?: boolean;
  extra_config?: Record<string, unknown> | null;
}

// ── Creazione dal form ─────────────────────────────────────────────────────

/** Ricorrenza come la produce il form di creazione (RecurrenceConfig). */
export interface RecurrenceInput {
  pattern?: RecurrencePattern | string;
  interval?: number;
  days_of_week?: number[];
  day_of_month?: number;
  end_type?: EndType | string;
  end_date?: string | null;
  end_count?: number | null;
}

/**
 * Payload di POST /tasks/recurring/ dai campi del form di creazione: la serie parte
 * dalla scadenza scelta (o da adesso se manca), alla stessa ora. La prima occorrenza
 * è la prima che rispetta la ricorrenza: per il settimanale il primo dei giorni
 * scelti, per il mensile il giorno del mese scelto (senza, quello della scadenza).
 */
export function buildRecurringTaskPayload(input: {
  title: string;
  description?: string | null;
  dueDate?: string | null;
  priority?: Priority | string;
  categoryId?: number | null;
  recurrence: RecurrenceInput;
}): CreateRecurringTaskPayload {
  const { recurrence } = input;
  return {
    title: input.title,
    description: input.description || null,
    start_time: input.dueDate ? new Date(input.dueDate).toISOString() : new Date().toISOString(),
    priority: (input.priority || 'Media') as Priority,
    category_id: input.categoryId ?? null,
    recurrence_pattern: recurrence.pattern as RecurrencePattern,
    interval: recurrence.interval || 1,
    days_of_week: recurrence.days_of_week,
    ...(recurrence.pattern === 'monthly' && recurrence.day_of_month
      ? { day_of_month: recurrence.day_of_month }
      : {}),
    end_type: (recurrence.end_type || 'never') as EndType,
    end_date: recurrence.end_date || null,
    end_count: recurrence.end_count || null,
  };
}

/** Campi recurrence_* di un Task (taskService.addTask) da una RecurrenceInput. */
export function recurrenceToTaskFields(recurrence: RecurrenceInput) {
  return {
    is_recurring: true,
    recurrence_pattern: recurrence.pattern,
    recurrence_interval: recurrence.interval || 1,
    recurrence_days_of_week: recurrence.days_of_week,
    recurrence_day_of_month: recurrence.day_of_month,
    recurrence_end_type: recurrence.end_type || 'never',
    recurrence_end_date: recurrence.end_date || undefined,
    recurrence_end_count: recurrence.end_count || undefined,
  };
}

// 422 di FastAPI con un errore sul campo timezone
function isTimezoneRejection(error: any): boolean {
  const detail = error?.response?.data?.detail;
  return (
    error?.response?.status === 422 &&
    Array.isArray(detail) &&
    detail.some((item: any) => Array.isArray(item?.loc) && item.loc.includes('timezone'))
  );
}

// ── Service ────────────────────────────────────────────────────────────────

class RecurringTaskService {
  private static instance: RecurringTaskService;

  static getInstance(): RecurringTaskService {
    if (!RecurringTaskService.instance) {
      RecurringTaskService.instance = new RecurringTaskService();
    }
    return RecurringTaskService.instance;
  }

  async listRecurringTasks(options?: { activeOnly?: boolean }): Promise<RecurringTask[]> {
    const params = options?.activeOnly ? '?active_only=true' : '';
    const response = await axiosInstance.get<RecurringTask[]>(`/tasks/recurring/${params}`);
    return response.data;
  }

  async getRecurringTask(id: number): Promise<RecurringTask> {
    const response = await axiosInstance.get<RecurringTask>(`/tasks/recurring/${id}`);
    return response.data;
  }

  async createRecurringTask(payload: CreateRecurringTaskPayload): Promise<RecurringTask> {
    if (!payload.interval_minutes && !payload.recurrence_pattern) {
      throw new Error('At least one of interval_minutes or recurrence_pattern is required');
    }
    if (payload.recurrence_pattern === 'weekly' && (!payload.days_of_week || payload.days_of_week.length === 0)) {
      throw new Error('days_of_week is required when recurrence_pattern is "weekly"');
    }

    // If interval_minutes is set it takes precedence — omit recurrence_pattern from body
    const body: Record<string, unknown> = { ...payload };
    if (payload.interval_minutes) {
      delete body.recurrence_pattern;
    }
    // Giorni e orari della serie si calcolano nel fuso in cui l'utente li ha scelti
    let deviceTimezoneAdded = false;
    if (!payload.timezone) {
      const timezone = getDeviceTimezone();
      if (timezone) {
        body.timezone = timezone;
        deviceTimezoneAdded = true;
      } else {
        delete body.timezone;
      }
    }

    try {
      const response = await axiosInstance.post<RecurringTask>('/tasks/recurring/', body);
      return response.data;
    } catch (error: any) {
      // Un fuso del dispositivo che il server non riconosce non blocca la creazione:
      // senza, il server usa quello dell'utente
      if (!deviceTimezoneAdded || !isTimezoneRejection(error)) {
        throw error;
      }
      const { timezone: _rejected, ...withoutTimezone } = body;
      const response = await axiosInstance.post<RecurringTask>('/tasks/recurring/', withoutTimezone);
      return response.data;
    }
  }

  async updateRecurringTask(id: number, payload: UpdateRecurringTaskPayload): Promise<RecurringTask> {
    const response = await axiosInstance.patch<RecurringTask>(`/tasks/recurring/${id}`, payload);
    return response.data;
  }

  async deleteRecurringTask(id: number): Promise<void> {
    await axiosInstance.delete(`/tasks/recurring/${id}`);
  }

  async completeRecurringTask(id: number): Promise<RecurringTask> {
    const response = await axiosInstance.post<RecurringTask>(`/tasks/recurring/${id}/complete`, {});
    return response.data;
  }
}

export const recurringTaskService = RecurringTaskService.getInstance();
export default RecurringTaskService;
