/**
 * Protocollo WebSocket della chat vocale (/chat/voice-bot-websocket).
 *
 * Client -> server
 *   {"type":"auth","token":"Bearer ...","protocol":2}   primo messaggio
 *   <binario>                                           microfono, PCM16 mono 24 kHz
 *   {"type":"text","content":"..."}                     messaggio scritto
 *   {"type":"interrupt"}                                (v2) interrompe la risposta
 *   {"type":"end"} / {"type":"ping"}
 *
 * Server -> client
 *   {"type":"status","phase":...}   authenticated (con "protocol"), ready, speech_started,
 *                                   speech_stopped, agent_start, agent_end, audio_end,
 *                                   interrupted (conferma di interrupt), session_ended (+reason)
 *   <binario>                       (v2) audio della risposta, PCM16 mono 24 kHz
 *   {"type":"audio","data":b64}     (v1) audio della risposta in base64
 *   transcript / transcript_delta / tool_call / tool_output / error / warning / done / pong
 *
 * Un server che risponde "authenticated" senza "protocol" (versione precedente)
 * parla il protocollo 1: audio in base64 e niente interrupt lato server.
 */

export const VOICE_PROTOCOL_VERSION = 2;
export const VOICE_WS_PATH = '/chat/voice-bot-websocket';

export const CLOSE_NORMAL = 1000;
export const CLOSE_SERVER_ERROR = 1011;
export const CLOSE_AUTH_FAILED = 4001;
export const CLOSE_NO_VOICE_PLAN = 4003;
export const CLOSE_VOICE_QUOTA = 4029;

export type VoiceStatusPhase =
  | 'authenticated'
  | 'ready'
  | 'speech_started'
  | 'speech_stopped'
  | 'agent_start'
  | 'agent_end'
  | 'audio_end'
  | 'interrupted'
  | 'session_ended';

export interface VoiceStatusMessage {
  type: 'status';
  phase: VoiceStatusPhase | string;
  message?: string;
  protocol?: number;
  item_id?: string | null;
  reason?: string;
  tools_available?: boolean;
  max_session_seconds?: number;
}

export interface VoiceTranscriptMessage {
  type: 'transcript';
  role: 'user' | 'assistant';
  content: string;
  item_id?: string | null;
}

export interface VoiceTranscriptDeltaMessage {
  type: 'transcript_delta';
  role: 'assistant';
  delta: string;
  item_id?: string | null;
}

export interface VoiceToolCallMessage {
  type: 'tool_call';
  tool_name: string;
  tool_args?: string;
  call_id?: string | null;
}

export interface VoiceToolOutputMessage {
  type: 'tool_output';
  tool_name: string;
  output?: string;
  call_id?: string | null;
}

export interface VoiceErrorMessage {
  type: 'error';
  message: string;
  fatal?: boolean;
}

export interface VoiceWarningMessage {
  type: 'warning';
  message: string;
}

export interface VoiceLegacyAudioMessage {
  type: 'audio';
  data: string;
  chunk_index?: number;
}

export type VoiceServerMessage =
  | VoiceStatusMessage
  | VoiceTranscriptMessage
  | VoiceTranscriptDeltaMessage
  | VoiceToolCallMessage
  | VoiceToolOutputMessage
  | VoiceErrorMessage
  | VoiceWarningMessage
  | VoiceLegacyAudioMessage
  | { type: 'done' }
  | { type: 'pong' };

const KNOWN_TYPES = new Set([
  'status',
  'transcript',
  'transcript_delta',
  'tool_call',
  'tool_output',
  'error',
  'warning',
  'audio',
  'done',
  'pong',
]);

/** Decodifica un messaggio testuale del server; null se non valido o sconosciuto. */
export function parseServerMessage(raw: string): VoiceServerMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }
  const type = (data as { type?: unknown }).type;
  if (typeof type !== 'string' || !KNOWN_TYPES.has(type)) {
    return null;
  }
  return data as VoiceServerMessage;
}

/** Perché una sessione è terminata (per messaggi e decisioni dell'interfaccia). */
export type VoiceEndReason =
  | 'client' // chiusa dall'utente
  | 'idle_timeout' // inattività
  | 'max_duration' // durata massima raggiunta
  | 'session_closed' // il server ha chiuso la sessione
  | 'auth_failed'
  | 'no_voice_plan' // piano senza chat vocale (4003)
  | 'quota_exceeded' // quota mensile esaurita (4029)
  | 'server_error'
  | 'connection_lost'
  | 'microphone_unavailable';

export function endReasonFromClose(code: number, serverReason?: string | null): VoiceEndReason {
  switch (code) {
    case CLOSE_AUTH_FAILED:
      return 'auth_failed';
    case CLOSE_NO_VOICE_PLAN:
      return 'no_voice_plan';
    case CLOSE_VOICE_QUOTA:
      return 'quota_exceeded';
    case CLOSE_SERVER_ERROR:
      return 'server_error';
    case CLOSE_NORMAL:
      if (serverReason === 'idle_timeout' || serverReason === 'max_duration') {
        return serverReason;
      }
      return 'session_closed';
    default:
      return 'connection_lost';
  }
}

/** Testo da mostrare all'utente per il motivo di chiusura (null = nessun messaggio). */
export function describeEndReason(reason: VoiceEndReason): string | null {
  switch (reason) {
    case 'client':
      return null;
    case 'idle_timeout':
      return 'Sessione chiusa per inattività.';
    case 'max_duration':
      return 'Hai raggiunto la durata massima della sessione.';
    case 'session_closed':
      return 'La sessione vocale è terminata.';
    case 'auth_failed':
      return 'Sessione scaduta: effettua di nuovo l\'accesso.';
    case 'no_voice_plan':
      return 'La chat vocale non è inclusa nel tuo piano.';
    case 'quota_exceeded':
      return 'Hai esaurito la quota mensile della chat vocale.';
    case 'server_error':
      return 'Il server ha avuto un problema. Riprova tra poco.';
    case 'connection_lost':
      return 'Connessione persa.';
    case 'microphone_unavailable':
      return 'Microfono non disponibile.';
  }
}

/** Nomi leggibili dei tool MCP mostrati durante la chat vocale. */
const TOOL_LABELS: Record<string, string> = {
  add_task: 'Creo il task',
  add_multiple_tasks: 'Creo i task',
  update_task: 'Aggiorno il task',
  complete_task: 'Completo il task',
  delete_task: 'Elimino il task',
  get_tasks: 'Cerco i task',
  get_overdue_tasks: 'Controllo i task scaduti',
  get_upcoming_tasks: 'Controllo le prossime scadenze',
  get_task_stats: 'Calcolo le statistiche',
  show_tasks_to_user: 'Preparo la lista dei task',
  get_my_categories: 'Leggo le categorie',
  create_category: 'Creo la categoria',
  update_category: 'Aggiorno la categoria',
  delete_category: 'Elimino la categoria',
  show_categories_to_user: 'Preparo le categorie',
  show_category_details: 'Apro la categoria',
  get_notes: 'Leggo le note',
  create_note: 'Creo la nota',
  update_note: 'Aggiorno la nota',
  delete_note: 'Elimino la nota',
  show_notes_to_user: 'Preparo le note',
};

export function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? name.replace(/_/g, ' ');
}
