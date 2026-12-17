import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useFocusEffect } from "@react-navigation/native";
import { NotesStore, type NotesState } from "./notesStore";

export type { NotesState };

export interface UseNotesOptions {
  autoRefreshOnFocus?: boolean;
}

export interface NotesActions {
  addNote: (text: string) => Promise<void>;
  updateNote: (id: string, updates: { text?: string; color?: string }) => Promise<void>;
  deleteNote: (id: string) => Promise<void>;
  updateNotePosition: (
    id: string,
    position: { x: number; y: number }
  ) => Promise<void>;
  refreshNotes: () => Promise<void>;
  clearError: () => void;
  generateRandomPosition: () => { x: number; y: number };
}

export function useNotes(
  options: UseNotesOptions = {}
): [NotesState, NotesActions] {
  const { autoRefreshOnFocus = true } = options;

  // Stato e operazioni stanno in NotesStore (testabile senza React):
  // il hook lo collega al ciclo di vita del componente
  const [store] = useState(() => new NotesStore());
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);

  // Al focus della schermata (anche il primo) o, senza auto-refresh, al montaggio
  useFocusEffect(
    useCallback(() => {
      if (autoRefreshOnFocus) {
        void store.refreshNotes();
      }
    }, [autoRefreshOnFocus, store])
  );

  useEffect(() => {
    if (!autoRefreshOnFocus) {
      void store.refreshNotes();
    }
  }, [autoRefreshOnFocus, store]);

  const actions = useMemo<NotesActions>(
    () => ({
      addNote: store.addNote,
      updateNote: store.updateNote,
      deleteNote: store.deleteNote,
      updateNotePosition: store.updateNotePosition,
      refreshNotes: store.refreshNotes,
      clearError: store.clearError,
      generateRandomPosition: store.generateRandomPosition,
    }),
    [store]
  );

  return [state, actions];
}
