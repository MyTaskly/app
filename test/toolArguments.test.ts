import { readToolArgumentStrings } from '../src/components/BotChat/utils/toolArguments';

test('reads arguments from live tool events and stored chat history', () => {
  const args = { title: 'Test vocale', description: 'Locale', category_id: 2 };
  for (const payload of [args, JSON.stringify(args)]) {
    expect(readToolArgumentStrings(payload)).toEqual({ title: 'Test vocale', description: 'Locale' });
  }
});

test('ignores malformed or non-object widget arguments', () => {
  for (const payload of [undefined, null, '', '{', 'null', '12', '"test"', '["test"]']) {
    expect(readToolArgumentStrings(payload)).toEqual({});
  }
});
