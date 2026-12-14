// A strict JSON parser that refuses duplicate keys. JSON.parse keeps the last of two equal keys
// without complaint, which would silently drop a target from the registry (§10.1).

export class JsonError extends Error {
  constructor(message: string, readonly offset: number) {
    super(message);
    this.name = 'JsonError';
  }
}

export function parseJsonStrict(text: string): unknown {
  let i = 0;
  const fail = (msg: string): never => {
    const before = text.slice(0, i);
    const line = before.split('\n').length;
    const col = i - before.lastIndexOf('\n');
    throw new JsonError(`${msg} at line ${line}, column ${col}`, i);
  };
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i]!)) i++; };
  const value = (path: string): unknown => {
    ws();
    const c = text[i];
    if (c === '{') return obj(path);
    if (c === '[') return arr(path);
    if (c === '"') return str();
    if (c === 't' && text.startsWith('true', i)) { i += 4; return true; }
    if (c === 'f' && text.startsWith('false', i)) { i += 5; return false; }
    if (c === 'n' && text.startsWith('null', i)) { i += 4; return null; }
    return num();
  };
  const obj = (path: string): Record<string, unknown> => {
    i++;
    const out: Record<string, unknown> = {};
    const seen = new Set<string>();
    ws();
    if (text[i] === '}') { i++; return out; }
    for (;;) {
      ws();
      if (text[i] !== '"') fail('expected a property name');
      const key = str();
      const where = path ? `${path}.${key}` : key;
      if (seen.has(key)) fail(`duplicate key "${where}"`);
      seen.add(key);
      ws();
      if (text[i] !== ':') fail('expected ":"');
      i++;
      Object.defineProperty(out, key, { value: value(where), enumerable: true, writable: true, configurable: true });
      ws();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === '}') { i++; return out; }
      fail('expected "," or "}"');
    }
  };
  const arr = (path: string): unknown[] => {
    i++;
    const out: unknown[] = [];
    ws();
    if (text[i] === ']') { i++; return out; }
    for (;;) {
      out.push(value(`${path}[${out.length}]`));
      ws();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === ']') { i++; return out; }
      fail('expected "," or "]"');
    }
  };
  const str = (): string => {
    const start = i;
    i++;
    for (;;) {
      const c = text[i];
      if (c === undefined) fail('unterminated string');
      if (c === '"') { i++; break; }
      if (c === '\\') { i += 2; continue; }
      if (c! < ' ') fail('control character in string');
      i++;
    }
    try {
      return JSON.parse(text.slice(start, i)) as string;
    } catch {
      i = start;
      return fail('invalid escape in string');
    }
  };
  const num = (): number => {
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
    if (!m) fail('unexpected character');
    i += m![0].length;
    return Number(m![0]);
  };
  const result = value('');
  ws();
  if (i !== text.length) fail('unexpected text after the document');
  return result;
}
