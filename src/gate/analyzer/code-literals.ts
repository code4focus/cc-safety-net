export type LiteralFamily = 'python' | 'javascript' | 'simple' | 'opaque';

export type CodeLiteral = {
  readonly start: number;
  readonly text: string;
  readonly tokenStart: number;
  readonly tokenEnd: number;
};

type LiteralScan = {
  readonly masked: string[];
  readonly commentFree: string[];
  readonly literals: CodeLiteral[];
  readonly comments: string[];
};

export type MaskedCode =
  | {
      readonly kind: 'masked';
      readonly masked: string;
      readonly commentFree: string;
      readonly literals: readonly CodeLiteral[];
      readonly comments: readonly string[];
    }
  | { readonly kind: 'unmaskable' };

export type MaskStringLiteralsOptions = {
  readonly stripJsComments?: boolean;
};

const PYTHON_STRING_PREFIX = /(?:^|[^\w])([rRbBuUfF]{1,2})$/;
const UNMASKABLE_SIMPLE_CODE = /^(?:`|%[qQwWiIxX]?[([{<|!/]|<<<?[~-]?['"]?[A-Za-z_])/;
const SIMPLE_INTERPOLATION = /#\{|\$\{|\{\$|[$@][A-Za-z_]/;
const HOLE_UNREADABLE_CHARACTER: Partial<Record<LiteralFamily, string>> = {
  python: '#',
  javascript: '/',
};

export function maskStringLiterals(
  code: string,
  family: LiteralFamily,
  options: MaskStringLiteralsOptions = {},
): MaskedCode {
  if (family === 'opaque') return { kind: 'unmaskable' };
  const scan: LiteralScan = {
    masked: code.split(''),
    commentFree: code.split(''),
    literals: [],
    comments: [],
  };
  return maskCode(code, 0, family, scan, false, options) === null
    ? { kind: 'unmaskable' }
    : {
        kind: 'masked',
        masked: scan.masked.join(''),
        commentFree: scan.commentFree.join(''),
        literals: scan.literals,
        comments: scan.comments,
      };
}

function maskCode(
  code: string,
  from: number,
  family: LiteralFamily,
  scan: LiteralScan,
  insideHole: boolean,
  options: MaskStringLiteralsOptions,
): number | null {
  let openBraces = 0;
  for (let index = from; index < code.length; index++) {
    const char = code[index] ?? '';
    if (insideHole && char === '}' && openBraces === 0) return index;
    if (insideHole && char === HOLE_UNREADABLE_CHARACTER[family]) return null;
    const commentSpanEnd = findCommentEnd(code, index, family, options);
    if (commentSpanEnd === null) return null;
    if (commentSpanEnd !== undefined) {
      scan.comments.push(code.slice(index, commentSpanEnd));
      scan.masked.fill(' ', index, commentSpanEnd);
      scan.commentFree.fill(' ', index, commentSpanEnd);
      index = commentSpanEnd - 1;
      continue;
    }
    if (char === '{') openBraces++;
    if (char === '}') openBraces--;
    if (family === 'simple' && (char === '`' || char === '%' || char === '<')) {
      if (UNMASKABLE_SIMPLE_CODE.test(code.slice(index))) return null;
    }
    const quote =
      char === "'" || char === '"' || (family === 'javascript' && char === '`') ? char : null;
    if (quote === null) continue;
    if (quote === '`' && isTaggedTemplate(code, index)) return null;

    const prefix = family === 'python' ? pythonStringPrefix(code, index) : '';
    const delimiter =
      family === 'python' && code.startsWith(quote.repeat(3), index) ? quote.repeat(3) : quote;
    const start = index + delimiter.length;
    const interpolated = quote === '`' || /[fF]/.test(prefix);
    const tokenStart = index - prefix.length;
    const end = interpolated
      ? maskInterpolatedLiteral(code, tokenStart, start, delimiter, family, scan, options)
      : findLiteralEnd(code, start, delimiter);
    if (end === null) return null;
    if (!interpolated) {
      const text = code.slice(start, end);
      if (family === 'simple' && quote === '"' && SIMPLE_INTERPOLATION.test(text)) return null;
      scan.literals.push({ start, text, tokenStart, tokenEnd: end + delimiter.length });
      scan.masked.fill(' ', start, end);
    }
    scan.masked.fill(' ', index, start);
    scan.masked.fill(' ', end, end + delimiter.length);
    index = end + delimiter.length - 1;
  }
  return insideHole ? null : code.length;
}

function maskInterpolatedLiteral(
  code: string,
  tokenStart: number,
  start: number,
  delimiter: string,
  family: LiteralFamily,
  scan: LiteralScan,
  options: MaskStringLiteralsOptions,
): number | null {
  const holeOpener = family === 'python' ? '{' : '${';
  const multiline = delimiter === '`' || delimiter.length === 3;
  let text = '';
  for (let cursor = start; cursor < code.length; cursor++) {
    const char = code[cursor] ?? '';
    if (code.startsWith(delimiter, cursor)) {
      scan.literals.push({ start, text, tokenStart, tokenEnd: cursor + delimiter.length });
      return cursor;
    }
    if (!multiline && (char === '\n' || char === '\r')) return null;
    const pythonDoubledBrace =
      family === 'python' && (char === '{' || char === '}') && code[cursor + 1] === char;
    if (!pythonDoubledBrace && code.startsWith(holeOpener, cursor)) {
      const holeEnd = maskCode(code, cursor + holeOpener.length, family, scan, true, options);
      if (holeEnd === null) return null;
      text += `${holeOpener}}`;
      scan.masked.fill(' ', cursor, cursor + holeOpener.length);
      scan.masked[holeEnd] = ' ';
      cursor = holeEnd;
      continue;
    }
    const escapesNext = char === '\\' && !(family === 'python' && code[cursor + 1] === '{');
    const crlfContinuation = escapesNext && code[cursor + 1] === '\r' && code[cursor + 2] === '\n';
    const width = crlfContinuation ? 3 : escapesNext || pythonDoubledBrace ? 2 : 1;
    text += code.slice(cursor, cursor + width);
    scan.masked.fill(' ', cursor, cursor + width);
    cursor += width - 1;
  }
  return null;
}

function pythonStringPrefix(code: string, index: number): string {
  return PYTHON_STRING_PREFIX.exec(code.slice(Math.max(0, index - 3), index))?.[1] ?? '';
}

function findLiteralEnd(code: string, start: number, delimiter: string): number | null {
  const multiline = delimiter.length === 3;
  for (let cursor = start; cursor < code.length; cursor++) {
    const char = code[cursor];
    if (char === '\\') {
      cursor += code[cursor + 1] === '\r' && code[cursor + 2] === '\n' ? 2 : 1;
      continue;
    }
    if (!multiline && (char === '\n' || char === '\r')) return null;
    if (code.startsWith(delimiter, cursor)) return cursor;
  }
  return null;
}

function findCommentEnd(
  code: string,
  index: number,
  family: LiteralFamily,
  options: MaskStringLiteralsOptions,
): number | null | undefined {
  if (
    (family === 'python' && code[index] === '#') ||
    (options.stripJsComments && family === 'javascript' && code.startsWith('//', index))
  ) {
    const lineEnd = code.slice(index).search(/[\r\n]/);
    return lineEnd === -1 ? code.length : index + lineEnd;
  }
  if (options.stripJsComments && family === 'javascript' && code.startsWith('/*', index)) {
    const closeIndex = code.indexOf('*/', index + 2);
    return closeIndex === -1 ? null : closeIndex + 2;
  }
  return undefined;
}

function isTaggedTemplate(code: string, index: number): boolean {
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const char = code[cursor];
    if (!char || /\s/.test(char)) continue;
    return /[\w$\])]/.test(char);
  }
  return false;
}
