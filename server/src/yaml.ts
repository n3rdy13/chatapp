// A small YAML reader for character files (text-generation-webui). It reads top-level
// "key: value" pairs: plain, 'single' or "double" quoted values, and block text (| and >,
// with - or + after them). Nested maps and lists are kept as text, which character files
// don't use.

function unquoteDouble(s: string): string {
  return s.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_, e: string) => {
    if (e[0] === 'u' || e[0] === 'x') return String.fromCharCode(parseInt(e.slice(1), 16));
    return ({ n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', '0': '\0', ' ': ' ' } as Record<string, string>)[e] ?? e;
  });
}

const indentOf = (line: string) => line.length - line.trimStart().length;

export function parseYaml(text: string): Record<string, string> {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const out: Record<string, string> = {};
  let i = 0;
  let found = false;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith('#') || line.trim() === '---' || indentOf(line) > 0) {
      i++;
      continue;
    }
    const m = /^([^:#][^:]*?|"[^"]*"|'[^']*'):(?:\s+(.*))?$/.exec(line);
    if (!m) throw new Error(`line ${i + 1} isn't "name: value"`);
    found = true;
    const key = m[1].trim().replace(/^["']|["']$/g, '');
    let value = (m[2] ?? '').trim();
    i++;
    const block = /^([|>])([+-]?)\d*\s*(#.*)?$/.exec(value);
    if (block) {
      const body: string[] = [];
      let indent = -1;
      while (i < lines.length && (lines[i].trim() === '' || indentOf(lines[i]) > 0)) {
        if (indent < 0 && lines[i].trim()) indent = indentOf(lines[i]);
        body.push(lines[i]);
        i++;
      }
      const raw = body.map((l) => (l.trim() ? l.slice(Math.max(0, indent)) : ''));
      let joined: string;
      if (block[1] === '|') {
        joined = raw.join('\n');
      } else {
        // Folded: single newlines become spaces, blank lines stay as line breaks.
        joined = raw.reduce((acc, l, n) => (n === 0 ? l : l === '' ? `${acc}\n` : acc.endsWith('\n') || acc === '' ? acc + l : `${acc} ${l}`), '');
      }
      if (block[2] === '+') value = joined;
      else if (block[2] === '-') value = joined.replace(/\n+$/, '');
      else value = joined.replace(/\n+$/, '') + '\n';
    } else if (value.startsWith('"')) {
      let s = value.slice(1);
      // A double-quoted value may run over several lines.
      while (!/(^|[^\\])(\\\\)*"\s*(#.*)?$/.test(s) && i < lines.length) {
        s += ' ' + lines[i].trim();
        i++;
      }
      value = unquoteDouble(s.replace(/"\s*(#.*)?$/, ''));
    } else if (value.startsWith("'")) {
      let s = value.slice(1);
      while (!/'\s*(#.*)?$/.test(s.replace(/''/g, '')) && i < lines.length) {
        s += ' ' + lines[i].trim();
        i++;
      }
      value = s.replace(/'\s*(#.*)?$/, '').replace(/''/g, "'");
    } else {
      // Plain text, which may carry on over more indented lines.
      value = value.replace(/\s+#.*$/, '');
      while (i < lines.length && lines[i].trim() && indentOf(lines[i]) > 0) {
        value += ' ' + lines[i].trim();
        i++;
      }
    }
    out[key] = value;
  }
  if (!found) throw new Error('no "name: value" lines');
  return out;
}
