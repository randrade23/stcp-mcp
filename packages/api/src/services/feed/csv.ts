/**
 * RFC 4180 CSV records as field arrays: quoted fields (doubled quotes, commas, newlines), BOM, CRLF, blank lines.
 * Lines without a quote take a fast path. An unterminated quoted field throws.
 */
export function* csvRecords(text: string): Generator<string[]> {
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (pos < text.length) {
    let nl = text.indexOf("\n", pos);
    if (nl === -1) nl = text.length;
    const line = text.slice(pos, text[nl - 1] === "\r" ? nl - 1 : nl);
    let fields: string[];
    if (!line.includes('"')) {
      fields = line.split(",");
      pos = nl + 1;
    } else {
      [fields, pos] = quotedRecord(text, pos);
    }
    if (fields.length === 1 && fields[0]!.trim() === "") continue;
    yield fields;
  }
}

function quotedRecord(src: string, start: number): [string[], number] {
  const fields: string[] = [];
  let field = "";
  let quoted = false;
  let i = start;
  for (; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c !== '"') field += c;
      else if (src[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") {
      fields.push(field);
      field = "";
    } else if (c === "\n" || (c === "\r" && src[i + 1] === "\n")) {
      i += c === "\r" ? 2 : 1;
      break;
    } else field += c;
  }
  if (quoted) throw new Error("unterminated quoted field");
  fields.push(field);
  return [fields, i];
}
