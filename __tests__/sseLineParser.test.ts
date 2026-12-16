import { createSSELineParser } from '../src/utils/sseLineParser';

describe('createSSELineParser', () => {
  it('returns complete lines and keeps partial lines buffered across chunks', () => {
    const parser = createSSELineParser();
    const event = JSON.stringify({ type: 'content', delta: 'Ciao come stai?' });

    expect(parser.push(`data: ${event.slice(0, 20)}`)).toEqual([]);
    expect(parser.push(`${event.slice(20)}\n\n`)).toEqual([`data: ${event}`]);
  });

  it('handles several events in one chunk, CRLF endings and empty lines', () => {
    const parser = createSSELineParser();
    const lines = parser.push('data: {"a":1}\r\n\r\ndata: {"b":2}\n\ndata: {"c"');
    expect(lines).toEqual(['data: {"a":1}', 'data: {"b":2}']);
    expect(parser.push(':3}\n')).toEqual(['data: {"c":3}']);
  });

  it('flushes a trailing line without terminator', () => {
    const parser = createSSELineParser();
    expect(parser.push('data: {"type":"done"}')).toEqual([]);
    expect(parser.flush()).toEqual(['data: {"type":"done"}']);
    expect(parser.flush()).toEqual([]);
  });
});
