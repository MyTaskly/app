/**
 * Parser di righe per lo stream SSE.
 * Un chunk di rete può terminare a metà di una riga (succede spesso con gli output dei tool,
 * che sono lunghi): la parte incompleta resta nel buffer e viene completata dal chunk
 * successivo. Prima ogni chunk veniva diviso per '\n' da solo e le righe spezzate venivano
 * scartate (testo mancante, widget bloccati in caricamento).
 */
export function createSSELineParser() {
  let buffer = '';
  return {
    /** Aggiunge testo decodificato e restituisce le righe complete (non vuote) */
    push(text: string): string[] {
      buffer += text;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      return lines
        .map((line) => line.replace(/\r$/, ''))
        .filter((line) => line.trim());
    },
    /** Restituisce l'eventuale ultima riga rimasta senza terminatore */
    flush(): string[] {
      const rest = buffer.trim();
      buffer = '';
      return rest ? [rest] : [];
    },
  };
}
