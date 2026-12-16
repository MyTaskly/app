import { getValidToken } from "./authService";
import { fetch } from 'expo/fetch';
import { API_BASE_URL } from '../constants/authConstants';
import { readSseData } from '../utils/sseData';
import { ToolWidget } from '../components/BotChat/types';
import {
  trackTextMessageSent,
  trackTextResponseReceived,
  trackTextChatError,
} from './analyticsService';


/**
 * Callback per gestire chunk di testo in streaming + widget tool + chat info
 */
export type StreamingCallback = (
  chunk: string,
  isComplete: boolean,
  toolWidgets?: ToolWidget[],
  chatInfo?: { chat_id: string; is_new: boolean }
) => void;

/**
 * Invia un messaggio testuale al bot e riceve una risposta in streaming
 * Utilizza l'endpoint /chat/text per la chat scritta con supporto streaming
 * @param {string} userMessage - Il messaggio dell'utente da inviare al bot
 * @param {string} modelType - Il tipo di modello da utilizzare ('base' o 'advanced')
 * @param {StreamingCallback} onStreamChunk - Callback per ricevere chunk in streaming + widgets (opzionale)
 * @param {string} chatId - Optional chat ID to identify the chat session
 * @returns {Promise<{text: string, toolWidgets: ToolWidget[], chat_id?: string, is_new?: boolean}>} - La risposta completa del bot con widgets e chat info
 */
export async function sendMessageToBot(
  userMessage: string,
  modelType: "base" | "advanced" = "base",
  onStreamChunk?: StreamingCallback,
  chatId?: string,
  signal?: AbortSignal,
): Promise<{text: string, toolWidgets: ToolWidget[], chat_id?: string, is_new?: boolean, quotaExceeded?: boolean, remainingMessages?: number, rateLimitReset?: number}> {
  try {
    // Verifica che l'utente sia autenticato
    const token = await getValidToken();
    if (!token) {
      return {
        text: "Mi dispiace, sembra che tu non sia autenticato. Effettua il login per continuare.",
        toolWidgets: [],
      };
    }

    // ── Analytics: traccia invio messaggio ──
    trackTextMessageSent(modelType);
    const messageStartTime = Date.now();

    // Costruisci il payload per la richiesta
    const requestPayload: any = {
      quest: userMessage,
      model: modelType,
    };

    // Aggiungi chat_id se fornito per salvare i messaggi nella cronologia
    if (chatId) {
      requestPayload.chat_id = chatId;
    }

    // Invia la richiesta al server con supporto streaming usando expo fetch
    const apiUrl = `${API_BASE_URL}/chat/text`;
    const response = await fetch(apiUrl, {
      method: "POST",
      signal,
      headers: {
        Authorization: `Bearer ${token.replace(/^Bearer\s+/i, '')}`,
        "Content-Type": "application/json",
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(requestPayload),
    });

    if (!response.ok) {
      if (response.status === 429) {
        const rateLimitReset = response.headers.get('X-RateLimit-Reset');
        return {
          text: '',
          toolWidgets: [],
          quotaExceeded: true,
          rateLimitReset: rateLimitReset ? parseInt(rateLimitReset, 10) : undefined,
        };
      }
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    // Read remaining quota from headers before consuming body
    const rateLimitRemainingHeader = response.headers.get('X-RateLimit-Remaining');
    const remainingMessages = rateLimitRemainingHeader && /^\d+$/.test(rateLimitRemainingHeader)
      ? Number(rateLimitRemainingHeader) : undefined;

    if (!response.body) throw new Error('Nessun body nella risposta');
    let fullMessage = '';
    let streamFailed = false;

    // Mappa per tracciare i widget tool (usa item_index come chiave)
    const toolWidgetsMap = new Map<number, ToolWidget>();
    // Mappa per tracciare tool_name per ogni item_index (workaround per tool_name: "unknown")
    const toolNamesMap = new Map<number, string>();
    // Variabili per tracciare chat_id ricevuto dal server
    let receivedChatId: string | undefined;
    let isNewChat: boolean | undefined;

    for await (const data of readSseData(response.body)) {
      if (!data.startsWith('{')) continue;
      try {
              const parsed = JSON.parse(data);

              // EVENTO: chat_info - Riceve informazioni sulla chat
              if (parsed.type === 'chat_info') {
                receivedChatId = parsed.chat_id;
                isNewChat = parsed.is_new;
                console.log(`[TEXTBOTSERVICE] Chat info ricevuto: chat_id=${receivedChatId}, is_new=${isNewChat}`);

                // Notifica UI del chat_id ricevuto
                if (onStreamChunk) {
                  onStreamChunk('', false, Array.from(toolWidgetsMap.values()), {
                    chat_id: receivedChatId,
                    is_new: isNewChat || false,
                  });
                }
              }

              // EVENTO: tool_call - Crea widget in loading
              if (parsed.type === 'tool_call') {
                // Salva il tool_name per questo item_index
                toolNamesMap.set(parsed.item_index, parsed.tool_name);

                const widgetId = `tool_${parsed.item_index}`;
                const newWidget = {
                  id: widgetId,
                  toolName: parsed.tool_name,
                  status: 'loading' as const,
                  itemIndex: parsed.item_index,
                  toolArgs: parsed.tool_args,
                };
                toolWidgetsMap.set(parsed.item_index, newWidget);

                // Notifica UI del nuovo widget loading
                if (onStreamChunk) {
                  onStreamChunk('', false, Array.from(toolWidgetsMap.values()));
                }
              }

              // EVENTO: tool_output - Aggiorna widget con risultato
              if (parsed.type === 'tool_output') {
                // Usa item_index per trovare il widget (ignora tool_name che può essere "unknown")
                let widget = toolWidgetsMap.get(parsed.item_index);
                let widgetKey = parsed.item_index; // Traccia la chiave corretta del widget

                // WORKAROUND: Se non trova il widget per item_index, cerca per tool_name
                // (il server a volte usa index diversi per tool_call e tool_output)
                if (!widget && parsed.tool_name !== 'unknown') {
                  // Trova widget E la sua chiave originale
                  for (const [key, w] of toolWidgetsMap.entries()) {
                    if (w.toolName === parsed.tool_name && w.status === 'loading') {
                      widget = w;
                      widgetKey = key; // Usa la chiave originale del widget
                      break;
                    }
                  }
                }

                // WORKAROUND 2: Se tool_name è "unknown", cerca l'ultimo widget in loading
                if (!widget && parsed.tool_name === 'unknown') {
                  // Trova l'ultimo widget loading E la sua chiave
                  let lastLoadingKey: number | undefined;
                  for (const [key, w] of toolWidgetsMap.entries()) {
                    if (w.status === 'loading') {
                      widget = w;
                      lastLoadingKey = key;
                    }
                  }
                  if (lastLoadingKey !== undefined) {
                    widgetKey = lastLoadingKey;
                  }
                }

                if (widget) {
                  try {
                    // Parsa l'output JSON del tool
                    let outputData = JSON.parse(parsed.output);

                    // Se l'output è wrappato in {"type":"text","text":"..."}, estrailo
                    if (outputData.type === 'text' && outputData.text) {
                      outputData = JSON.parse(outputData.text);
                    }

                    widget.status = outputData.success !== false ? 'success' : 'error';
                    widget.toolOutput = outputData;
                    widget.errorMessage = outputData.success === false ? outputData.message : undefined;

                    // Usa il tool_name salvato dal tool_call se quello nell'output è "unknown"
                    if (parsed.tool_name === 'unknown' && toolNamesMap.has(widgetKey)) {
                      widget.toolName = toolNamesMap.get(widgetKey)!;
                    }
                  } catch (e: any) {
                    widget.status = 'error';
                    widget.errorMessage = 'Errore parsing output tool';
                    console.error('[TEXTBOTSERVICE] Error parsing tool output:', e);
                  }

                  // IMPORTANTE: Aggiorna il widget nella posizione ORIGINALE, non creare un duplicato
                  toolWidgetsMap.set(widgetKey, widget);

                  // Notifica UI dell'aggiornamento widget
                  if (onStreamChunk) {
                    onStreamChunk('', false, Array.from(toolWidgetsMap.values()));
                  }
                } else {
                  console.warn('[TEXTBOTSERVICE] Widget not found for index:', parsed.item_index);
                }
              }

              // EVENTO: content - Accumula testo messaggio
              if (parsed.type === 'content' && (parsed.delta || parsed.content)) {
                const textChunk = parsed.delta || parsed.content;
                fullMessage += textChunk;

                // Chiama la callback con testo + widgets attuali
                if (onStreamChunk) {
                  onStreamChunk(textChunk, false, Array.from(toolWidgetsMap.values()));
                }
              }

              // EVENTO: error - Marca widgets loading come error
              if (parsed.type === 'error') {
                streamFailed = true;

                // Marca tutti i widget loading come error
                toolWidgetsMap.forEach((widget) => {
                  if (widget.status === 'loading') {
                    widget.status = 'error';
                    widget.errorMessage = parsed.message || 'Errore sconosciuto';
                  }
                });

                // Notifica UI dell'errore
                if (onStreamChunk) {
                  onStreamChunk('', false, Array.from(toolWidgetsMap.values()));
                }
              }

      } catch {
        // An invalid frame must not corrupt subsequent events or log chat data.
      }
    }

    // Notifica il completamento dello streaming
    if (onStreamChunk) {
      onStreamChunk('', true, Array.from(toolWidgetsMap.values()),
        receivedChatId ? { chat_id: receivedChatId, is_new: isNewChat || false } : undefined
      );
    }

    // ── Analytics: traccia risposta ricevuta ──
    trackTextResponseReceived(Date.now() - messageStartTime, modelType);

    return {
      text: fullMessage || (streamFailed ? 'Il servizio è temporaneamente non disponibile.' : 'Nessuna risposta ricevuta dal bot.'),
      toolWidgets: Array.from(toolWidgetsMap.values()),
      chat_id: receivedChatId,
      is_new: isNewChat,
      remainingMessages,
    };

  } catch (error: any) {
    if (signal?.aborted) throw error;
    console.error('Text chat request failed');

    // ── Analytics: traccia errore chat testuale ──
    trackTextChatError(error?.message ?? 'unknown');

    let errorMessage = "Mi dispiace, si è verificato un errore. Riprova più tardi.";

    // Gestisci errori specifici per fetch
    if (error.message?.includes('status: 401')) {
      errorMessage = "Sessione scaduta. Effettua nuovamente il login.";
    } else if (error.message?.includes('status: 429')) {
      errorMessage = "Troppe richieste. Riprova tra qualche secondo.";
    } else if (error.message?.includes('status: 5')) {
      errorMessage = "Il servizio è temporaneamente non disponibile. Riprova più tardi.";
    }

    // Ritorna messaggio di errore con widgets vuoti
    return {
      text: errorMessage,
      toolWidgets: [],
    };
  }
}

/**
 * Crea una nuova sessione chat sul server
 * @param {string} customChatId - Optional custom chat ID
 * @returns {Promise<string>} - Il chat_id della nuova sessione creata
 */
export async function createNewChat(customChatId?: string): Promise<string> {
  try {
    // Importa la funzione createChat dal chatHistoryService
    const { createChat } = await import('./chatHistoryService');

    // Crea la sessione chat sul server
    const chatData = await createChat(customChatId);

    console.log('✅ Nuova chat creata con ID:', chatData.chat_id);
    return chatData.chat_id;
  } catch (error) {
    console.error('❌ Errore durante la creazione della chat:', error);
    throw error;
  }
}

/**
 * Valida un messaggio prima dell'invio
 * @param {string} message - Il messaggio da validare
 * @returns {boolean} - True se il messaggio è valido
 */
export function validateMessage(message: string): boolean {
  if (!message || typeof message !== 'string') {
    return false;
  }

  const trimmedMessage = message.trim();

  // Controllo lunghezza minima e massima
  if (trimmedMessage.length === 0 || trimmedMessage.length > 5000) {
    return false;
  }

  return true;
}

/**
 * Formatta un messaggio per la visualizzazione
 * @param {string} message - Il messaggio da formattare
 * @returns {string} - Il messaggio formattato con supporto Markdown
 */
export function formatMessage(message: string): string {
  if (!message || typeof message !== 'string') {
    return "";
  }

  let formattedMessage = message.trim();

  // Converte alcuni pattern comuni in Markdown
  // Titoli con emoji task
  formattedMessage = formattedMessage.replace(
    /📅 TASK PER LA DATA (.+?):/g,
    '## 📅 Task per la data $1\n\n'
  );

  // Totale task trovati
  formattedMessage = formattedMessage.replace(
    /📊 Totale task trovati: (\d+)/g,
    '\n---\n**📊 Totale task trovati:** `$1`'
  );

  // Pattern per evidenziare i numeri di task
  formattedMessage = formattedMessage.replace(
    /(\d+) task/g,
    '**$1** task'
  );

  // Pattern per evidenziare le date
  formattedMessage = formattedMessage.replace(
    /(\d{4}-\d{2}-\d{2})/g,
    '`$1`'
  );

  // Pattern per evidenziare gli orari
  formattedMessage = formattedMessage.replace(
    /(\d{2}:\d{2})/g,
    '`$1`'
  );

  // Converti status in badge
  formattedMessage = formattedMessage.replace(
    /"status":\s*"([^"]+)"/g,
    '"status": **$1**'
  );

  // Converti category_name in evidenziato
  formattedMessage = formattedMessage.replace(
    /"category_name":\s*"([^"]+)"/g,
    '"category_name": *$1*'
  );

  return formattedMessage;
}

/**
 * Determina se una risposta del bot contiene dati strutturati (JSON)
 * @param {string} response - La risposta del bot
 * @returns {boolean} - True se la risposta contiene dati strutturati
 */
export function isStructuredResponse(response: string): boolean {
  if (!response || typeof response !== 'string') {
    return false;
  }

  try {
    const parsed = JSON.parse(response);
    return parsed && typeof parsed === 'object' && parsed.mode === 'view';
  } catch {
    return false;
  }
}

/**
 * Estrae i dati strutturati da una risposta del bot
 * @param {string} response - La risposta del bot in formato JSON
 * @returns {any} - I dati strutturati estratti o null se non validi
 */
export function extractStructuredData(response: string): any {
  try {
    return JSON.parse(response);
  } catch {
    return null;
  }
}
