import {
  Note,
  addNote,
  deleteNote,
  loadNotes,
  updateNote,
  updateNotePosition,
} from "../services/noteService";
import { canvasViewport, CANVAS_SIZE as ACTUAL_CANVAS_SIZE } from "../utils/canvasViewport";

const COLORS = [
  "#FFCDD2", // Rosa chiaro
  "#F8BBD0", // Rosa
  "#E1BEE7", // Violetto chiaro
  "#D1C4E9", // Violetto
  "#C5CAE9", // Indaco chiaro
  "#BBDEFB", // Blu chiaro
  "#B3E5FC", // Azzurro
  "#B2EBF2", // Ciano
  "#B2DFDB", // Verde acqua
  "#C8E6C9", // Verde chiaro
];

const TEMP_ID_PREFIX = "temp-";

export interface NotesState {
  notes: Note[];
  isLoading: boolean;
  error: string | null;
  nextZIndex: number;
}

const isValidNote = (note: any): boolean => {
  if (!note || typeof note !== "object") return false;
  if (!note.id || typeof note.id !== "string") return false;
  if (typeof note.text !== "string") return false;
  if (
    !note.position ||
    typeof note.position.x !== "number" ||
    typeof note.position.y !== "number"
  )
    return false;
  if (!isFinite(note.position.x) || !isFinite(note.position.y)) return false;
  return true;
};

/**
 * Stato e operazioni della lavagna delle note, senza React (usato da useNotes).
 *
 * Il refresh sostituisce le note con quelle del server, ma le modifiche locali
 * (ottimistiche) ancora in corso, o concluse dopo l'avvio della richiesta, non
 * sono in quella risposta: applicarla farebbe sparire, ad esempio, una nota
 * ancora in salvataggio. Si contano quindi le operazioni: una risposta più
 * vecchia di una modifica locale viene scartata e il refresh si ripete quando
 * le operazioni sono finite.
 */
export class NotesStore {
  private state: NotesState = {
    notes: [],
    isLoading: false,
    error: null,
    nextZIndex: 1,
  };
  private listeners = new Set<() => void>();

  private refreshSeq = 0;
  private mutationsInFlight = 0;
  private mutationVersion = 0;
  private refreshWhenIdle = false;
  // Salvataggi in corso: id temporaneo -> id del server (null se fallito)
  private pendingSaves = new Map<string, Promise<string | null>>();
  private tempCounter = 0;

  getState = (): NotesState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private setState(update: Partial<NotesState> | ((prev: NotesState) => NotesState)) {
    this.state =
      typeof update === "function" ? update(this.state) : { ...this.state, ...update };
    this.listeners.forEach((listener) => listener());
  }

  generateRandomPosition = () => {
    const noteWidth = 200;
    const noteHeight = 160;

    // Calcola il centro del viewport corrente in coordinate canvas
    const { translateX: tx, translateY: ty, scale: s, screenWidth: sw, screenHeight: sh } = canvasViewport;
    const currentScale = s || 1;

    const viewportCenterX = (-tx + sw / 2) / currentScale;
    const viewportCenterY = (-ty + sh / 2) / currentScale;

    // Aggiungi un piccolo offset casuale per evitare sovrapposizioni
    const offsetRange = 40;
    const x = viewportCenterX - noteWidth / 2 + (Math.random() * offsetRange * 2 - offsetRange);
    const y = viewportCenterY - noteHeight / 2 + (Math.random() * offsetRange * 2 - offsetRange);

    return {
      x: Math.max(0, Math.min(ACTUAL_CANVAS_SIZE - noteWidth, x)),
      y: Math.max(0, Math.min(ACTUAL_CANVAS_SIZE - noteHeight, y)),
    };
  };

  refreshNotes = async (): Promise<void> => {
    const seq = ++this.refreshSeq;
    const versionAtStart = this.mutationVersion;

    this.setState({ isLoading: true, error: null });

    try {
      const fetchedNotes = await loadNotes();

      // Superato da un refresh più recente: decide quello
      if (seq !== this.refreshSeq) return;

      if (this.mutationsInFlight > 0 || this.mutationVersion !== versionAtStart) {
        // Risposta precedente a una modifica locale: si riprova a operazioni finite
        this.setState({ isLoading: false });
        if (this.mutationsInFlight > 0) {
          this.refreshWhenIdle = true;
        } else {
          void this.refreshNotes();
        }
        return;
      }

      // Valida e filtra le note
      const validNotes = fetchedNotes.filter(isValidNote);
      if (validNotes.length !== fetchedNotes.length) {
        console.warn(`Filtrate ${fetchedNotes.length - validNotes.length} note non valide`);
      }

      this.setState((prev) => {
        // Lo zIndex è solo locale: si conserva quello delle note già a schermo
        const localZIndex = new Map(prev.notes.map((note) => [note.id, note.zIndex]));
        const notes = validNotes.map((note) => ({
          ...note,
          zIndex: localZIndex.get(note.id) ?? note.zIndex ?? 1,
        }));
        const maxZIndex = notes.reduce((max, note) => Math.max(max, note.zIndex || 1), 0);
        return {
          ...prev,
          notes,
          nextZIndex: maxZIndex + 1,
          isLoading: false,
          error: null,
        };
      });
    } catch (error: any) {
      if (seq !== this.refreshSeq) return;
      // Le note a schermo restano: un errore di rete non deve svuotare la lavagna
      console.error("Errore nel caricamento delle note:", error);
      this.setState({
        isLoading: false,
        error: "Impossibile caricare le note dal server",
      });
    }
  };

  private beginMutation() {
    this.mutationsInFlight += 1;
    this.mutationVersion += 1;
  }

  // needsRefresh: dopo un errore si ricaricano le note dal server per
  // annullare l'aggiornamento ottimistico
  private endMutation(needsRefresh = false) {
    this.mutationsInFlight -= 1;
    this.mutationVersion += 1;
    if (needsRefresh) {
      this.refreshWhenIdle = true;
    }
    if (this.mutationsInFlight === 0 && this.refreshWhenIdle) {
      this.refreshWhenIdle = false;
      void this.refreshNotes();
    }
  }

  // Id da usare con il server: per una nota ancora in salvataggio si attende
  // l'id definitivo (null se il salvataggio è fallito e la nota non esiste)
  private async resolveNoteId(id: string): Promise<string | null> {
    const pendingSave = this.pendingSaves.get(id);
    return pendingSave ? pendingSave : id;
  }

  addNote = async (text: string): Promise<void> => {
    if (!text.trim()) return;

    this.tempCounter += 1;
    const tempId = `${TEMP_ID_PREFIX}${Date.now()}-${this.tempCounter}`;

    // Dati inviati al server (lo zIndex è solo locale)
    const noteToSave: Note = {
      id: tempId,
      text: text.trim(),
      position: this.generateRandomPosition(),
      color: COLORS[Math.floor(Math.random() * COLORS.length)],
      zIndex: 1,
    };

    this.setState((prev) => ({
      ...prev,
      notes: [...prev.notes, { ...noteToSave, zIndex: prev.nextZIndex }],
      nextZIndex: prev.nextZIndex + 1,
    }));

    this.beginMutation();
    const save = addNote(noteToSave).then((savedNote) => {
      if (!savedNote) {
        throw new Error("Utente non autenticato");
      }
      return savedNote;
    });
    this.pendingSaves.set(
      tempId,
      save.then(
        (savedNote) => savedNote.id,
        () => null
      )
    );

    try {
      const savedNote = await save;
      this.setState((current) => {
        const alreadyShown = current.notes.some((note) => note.id === savedNote.id);
        return {
          ...current,
          notes: alreadyShown
            ? current.notes.filter((note) => note.id !== tempId)
            : current.notes.map((note) =>
                note.id === tempId ? { ...note, id: savedNote.id } : note
              ),
        };
      });
    } catch (error: any) {
      console.error("Errore nel salvataggio della nota:", error);
      this.setState((current) => ({
        ...current,
        notes: current.notes.filter((note) => note.id !== tempId),
        error: "Impossibile salvare la nota",
      }));
    } finally {
      this.endMutation();
    }
  };

  updateNote = async (id: string, updates: { text?: string; color?: string }): Promise<void> => {
    if (!id.trim()) return;

    // Valida che ci sia almeno un campo da aggiornare
    if (!updates.text && !updates.color) return;

    // Prepara gli aggiornamenti
    const noteUpdates: Partial<Note> = {};
    if (updates.text !== undefined) {
      const trimmedText = updates.text.trim();
      if (!trimmedText) return; // Non permettere testo vuoto
      noteUpdates.text = trimmedText;
    }
    if (updates.color !== undefined) {
      noteUpdates.color = updates.color;
    }

    // Aggiornamento ottimistico
    this.setState((prev) => ({
      ...prev,
      notes: prev.notes.map((note) => (note.id === id ? { ...note, ...noteUpdates } : note)),
    }));

    this.beginMutation();
    let failed = false;
    try {
      const noteId = await this.resolveNoteId(id);
      if (!noteId) return; // Salvataggio fallito: la nota non esiste più
      await updateNote(noteId, noteUpdates);
    } catch (error: any) {
      console.error("Errore nell'aggiornamento della nota:", error);
      this.setState({ error: "Impossibile aggiornare la nota" });
      failed = true; // Ripristina lo stato del server
    } finally {
      this.endMutation(failed);
    }
  };

  deleteNote = async (id: string): Promise<void> => {
    if (!id.trim()) return;

    // Rimozione ottimistica
    this.setState((prev) => ({
      ...prev,
      notes: prev.notes.filter((note) => note.id !== id),
    }));

    this.beginMutation();
    let failed = false;
    try {
      const noteId = await this.resolveNoteId(id);
      if (!noteId) return; // Salvataggio fallito: niente da eliminare
      await deleteNote(noteId);
    } catch (error: any) {
      console.error("Errore nell'eliminazione della nota:", error);
      this.setState({ error: "Impossibile eliminare la nota" });
      failed = true; // Ripristina lo stato del server
    } finally {
      this.endMutation(failed);
    }
  };

  updateNotePosition = async (id: string, newPosition: { x: number; y: number }): Promise<void> => {
    if (!id.trim() || !isFinite(newPosition.x) || !isFinite(newPosition.y)) return;

    // Aggiornamento ottimistico della posizione
    this.setState((prev) => ({
      ...prev,
      notes: prev.notes.map((note) => (note.id === id ? { ...note, position: newPosition } : note)),
    }));

    this.beginMutation();
    try {
      const noteId = await this.resolveNoteId(id);
      if (!noteId) return;
      await updateNotePosition(noteId, newPosition);
    } catch (error: any) {
      console.error("Errore nell'aggiornamento della posizione:", error);
      // Non mostriamo errore per le posizioni per non interrompere il drag
    } finally {
      this.endMutation();
    }
  };

  clearError = () => {
    this.setState({ error: null });
  };
}
