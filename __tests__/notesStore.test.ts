jest.mock('../src/utils/canvasViewport', () => ({
  CANVAS_SIZE: 1600,
  canvasViewport: { translateX: 0, translateY: 0, scale: 1, screenWidth: 400, screenHeight: 800 },
}));
jest.mock('../src/services/noteService', () => ({
  loadNotes: jest.fn(),
  addNote: jest.fn(),
  updateNote: jest.fn(),
  deleteNote: jest.fn(),
  updateNotePosition: jest.fn(),
}));

import * as noteService from '../src/services/noteService';
import { NotesState, NotesStore } from '../src/hooks/notesStore';

const api = noteService as unknown as Record<
  'loadNotes' | 'addNote' | 'updateNote' | 'deleteNote' | 'updateNotePosition',
  jest.Mock
>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const serverNote = (id: string, text: string) => ({
  id,
  text,
  position: { x: 10, y: 20 },
  color: '#FFCDD2',
  zIndex: 1,
});

// Esegue tutte le continuazioni async in sospeso
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const texts = (state: NotesState) => state.notes.map((note) => `${note.id}:${note.text}`);

describe('NotesStore', () => {
  let store: NotesStore;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    api.loadNotes.mockResolvedValue([]);
    store = new NotesStore();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps a note that is still being saved when a refresh arrives', async () => {
    const save = deferred<any>();
    api.addNote.mockReturnValue(save.promise);

    void store.addNote('Comprare il latte');
    // Il server non ha ancora la nota: prima il refresh la faceva sparire
    api.loadNotes.mockResolvedValueOnce([]);
    await store.refreshNotes();
    expect(store.getState().notes.map((note) => note.text)).toEqual(['Comprare il latte']);

    // Salvata: il refresh rimandato riallinea con il server
    api.loadNotes.mockResolvedValueOnce([serverNote('42', 'Comprare il latte')]);
    save.resolve(serverNote('42', 'Comprare il latte'));
    await flush();
    expect(texts(store.getState())).toEqual(['42:Comprare il latte']);
    expect(api.loadNotes).toHaveBeenCalledTimes(2);
  });

  it('keeps the notes on screen when a refresh fails', async () => {
    api.loadNotes.mockResolvedValueOnce([serverNote('1', 'Prima')]);
    await store.refreshNotes();
    expect(texts(store.getState())).toEqual(['1:Prima']);

    api.loadNotes.mockRejectedValueOnce(new Error('Network Error'));
    await store.refreshNotes();
    expect(texts(store.getState())).toEqual(['1:Prima']);
    expect(store.getState().error).toBe('Impossibile caricare le note dal server');
    expect(store.getState().isLoading).toBe(false);
  });

  it('ignores a refresh response that arrives after a newer one', async () => {
    const older = deferred<any[]>();
    const newer = deferred<any[]>();
    api.loadNotes.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);

    const first = store.refreshNotes();
    const second = store.refreshNotes();
    newer.resolve([serverNote('2', 'Nuova')]);
    await second;
    older.resolve([serverNote('1', 'Vecchia')]);
    await first;
    expect(texts(store.getState())).toEqual(['2:Nuova']);
  });

  it('sends edits and deletes of an unsaved note with the server id', async () => {
    const firstSave = deferred<any>();
    const secondSave = deferred<any>();
    api.addNote.mockReturnValueOnce(firstSave.promise).mockReturnValueOnce(secondSave.promise);
    api.updateNote.mockResolvedValue(null);
    api.deleteNote.mockResolvedValue({});

    void store.addNote('Da modificare');
    void store.addNote('Da eliminare');
    const [toEdit, toDelete] = store.getState().notes;
    expect(toEdit.id).not.toBe(toDelete.id);

    void store.updateNote(toEdit.id, { text: 'Modificata' });
    void store.deleteNote(toDelete.id);
    await flush();
    // Nessuna chiamata con l'id temporaneo
    expect(api.updateNote).not.toHaveBeenCalled();
    expect(api.deleteNote).not.toHaveBeenCalled();

    api.loadNotes.mockResolvedValue([serverNote('7', 'Modificata')]);
    firstSave.resolve(serverNote('7', 'Da modificare'));
    secondSave.resolve(serverNote('8', 'Da eliminare'));
    await flush();

    expect(api.updateNote).toHaveBeenCalledWith('7', { text: 'Modificata' });
    expect(api.deleteNote).toHaveBeenCalledWith('8');
    expect(texts(store.getState())).toEqual(['7:Modificata']);
  });

  it('drops a note whose save fails and skips its pending edits', async () => {
    const save = deferred<any>();
    api.addNote.mockReturnValue(save.promise);

    void store.addNote('Non salvata');
    const tempId = store.getState().notes[0].id;
    void store.updateNotePosition(tempId, { x: 50, y: 60 });
    save.reject(new Error('Network Error'));
    await flush();

    expect(store.getState().notes).toEqual([]);
    expect(store.getState().error).toBe('Impossibile salvare la nota');
    expect(api.updateNotePosition).not.toHaveBeenCalled();
  });

  it('notifies subscribers with a new snapshot until they unsubscribe', async () => {
    const listener = jest.fn();
    const unsubscribe = store.subscribe(listener);
    const initial = store.getState();
    // Senza modifiche lo snapshot resta lo stesso oggetto (useSyncExternalStore)
    expect(store.getState()).toBe(initial);

    api.loadNotes.mockResolvedValueOnce([serverNote('1', 'Prima')]);
    await store.refreshNotes();
    expect(listener).toHaveBeenCalled();
    expect(store.getState()).not.toBe(initial);

    const calls = listener.mock.calls.length;
    unsubscribe();
    store.clearError();
    expect(listener).toHaveBeenCalledTimes(calls);
  });
});
