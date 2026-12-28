/**
 * A small shell reader: enough of POSIX shell to find which programs a command runs, with what words, and whether
 * those words are written literally. It understands quotes, escapes, `$(…)` and backticks, heredocs, comments,
 * pipes and lists (`|`, `||`, `&&`, `;`, `&`, newlines), grouping, loops and `VAR=value` prefixes. It does not run
 * anything or expand variables: a word that depends on one is marked dynamic.
 */

export interface Word {
  /** The word with quotes removed. */
  text: string;
  /** It depends on a variable, a command substitution or a glob, so its value is only known when it runs. */
  dynamic: boolean;
}

export interface SimpleCommand {
  words: Word[];
  /** The bodies of heredocs given to this command, in order. */
  heredocs: string[];
  /** A file given as standard input (`< file`). */
  stdinFile?: string;
  /** Inside the body of a `for`, `while` or `until` loop. */
  inLoop: boolean;
  /** Commands found inside `$(…)` or backticks in this command's words. */
  nested: string[];
}

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'case', 'esac', '{', '}', '!', 'time', 'function']);
const LOOP_STARTS = new Set(['for', 'while', 'until', 'select']);

export function parseShell(source: string): SimpleCommand[] {
  const commands: SimpleCommand[] = [];
  let words: Word[] = [];
  let heredocs: string[] = [];
  let nested: string[] = [];
  let stdinFile: string | undefined;
  let loopDepth = 0;
  const pendingHeredocs: Array<{ tag: string; strip: boolean; target: string[] }> = [];
  let i = 0;

  const finish = () => {
    // Keywords lead commands (`do eos …`, `then …`); loop headers (`for x in …`) are not commands to inspect.
    while (words.length && !words[0].dynamic && KEYWORDS.has(words[0].text)) {
      const keyword = words.shift()!.text;
      if (keyword === 'do') loopDepth++;
      if (keyword === 'done') loopDepth = Math.max(0, loopDepth - 1);
    }
    if (words.length && LOOP_STARTS.has(words[0].text)) {
      words = [];
    }
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0].text)) words.shift();
    if (words.length || nested.length) commands.push({ words, heredocs, stdinFile, inLoop: loopDepth > 0, nested });
    words = [];
    heredocs = [];
    nested = [];
    stdinFile = undefined;
  };

  const readHeredocBodies = () => {
    // Heredoc bodies start on the line after the command that opened them.
    for (const pending of pendingHeredocs.splice(0)) {
      const lines: string[] = [];
      while (i < source.length) {
        const end = source.indexOf('\n', i);
        const line = source.slice(i, end === -1 ? source.length : end);
        i = end === -1 ? source.length : end + 1;
        const compare = pending.strip ? line.replace(/^\t+/, '') : line;
        if (compare === pending.tag) break;
        lines.push(pending.strip ? line.replace(/^\t+/, '') : line);
      }
      pending.target.push(lines.join('\n'));
    }
  };

  while (i < source.length) {
    const char = source[i];
    if (char === '\n') {
      i++;
      finish();
      // Each pending heredoc fills the array of the command that opened it (`python3 - <<EOF | jq` → python3's).
      if (pendingHeredocs.length) readHeredocBodies();
      continue;
    }
    if (char === ' ' || char === '\t' || char === '\r') {
      i++;
      continue;
    }
    if (char === '#' ) {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (char === '\\' && source[i + 1] === '\n') {
      i += 2;
      continue;
    }
    if (char === ';' || char === '&' || char === '|' || char === '(' || char === ')') {
      if (char === ';' && source[i + 1] === ';') i++;
      if ((char === '&' || char === '|') && source[i + 1] === char) i++;
      i++;
      finish();
      continue;
    }
    if (char === '<' && source[i + 1] === '<' && source[i + 2] !== '<') {
      i += 2;
      const strip = source[i] === '-';
      if (strip) i++;
      while (source[i] === ' ') i++;
      const { word, next } = readWord(source, i);
      i = next;
      pendingHeredocs.push({ tag: word.text, strip, target: heredocs });
      continue;
    }
    if (char === '<' && source[i + 1] !== '(') {
      i++;
      if (source[i] === '<') i++; // here-string: the next word is input, not a file
      while (source[i] === ' ') i++;
      const { word, next } = readWord(source, i);
      i = next;
      if (!word.dynamic) stdinFile = word.text;
      continue;
    }
    if (char === '>' || (/[0-9]/.test(char) && source[i + 1] === '>')) {
      while (source[i] === '>' || /[0-9&]/.test(source[i])) i++;
      while (source[i] === ' ') i++;
      i = readWord(source, i).next; // a redirect target is not a word of the command
      continue;
    }
    const { word, next, substitutions } = readWord(source, i);
    i = next;
    words.push(word);
    nested.push(...substitutions);
  }
  finish();
  return commands;
}

function readWord(source: string, start: number): { word: Word; next: number; substitutions: string[] } {
  let text = '';
  let dynamic = false;
  const substitutions: string[] = [];
  let i = start;
  while (i < source.length) {
    const char = source[i];
    if (/[\s;&|()<>]/.test(char)) break;
    if (char === '\\') {
      text += source[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (char === "'") {
      const end = source.indexOf("'", i + 1);
      text += source.slice(i + 1, end === -1 ? undefined : end);
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    if (char === '"') {
      i++;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '\\' && /["\\$`]/.test(source[i + 1] ?? '')) {
          text += source[i + 1];
          i += 2;
        } else if (source[i] === '$' || source[i] === '`') {
          const sub = substitution(source, i);
          if (sub.command !== undefined) substitutions.push(sub.command);
          dynamic = true;
          text += source.slice(i, sub.next);
          i = sub.next;
        } else text += source[i++];
      }
      i++;
      continue;
    }
    if (char === '$' || char === '`') {
      const sub = substitution(source, i);
      if (sub.command !== undefined) substitutions.push(sub.command);
      dynamic = true;
      text += source.slice(i, sub.next);
      i = sub.next;
      continue;
    }
    if (char === '*' || char === '?' || char === '[') dynamic = true;
    text += char;
    i++;
  }
  return { word: { text, dynamic }, next: i, substitutions };
}

/** `$(…)`, backticks, `${…}` or `$name` at `start`: where it ends, and the command inside, if it is one. */
function substitution(source: string, start: number): { next: number; command?: string } {
  if (source[start] === '`') {
    const end = source.indexOf('`', start + 1);
    return { next: end === -1 ? source.length : end + 1, command: source.slice(start + 1, end === -1 ? undefined : end) };
  }
  if (source[start + 1] === '(') {
    const arithmetic = source[start + 2] === '(';
    let depth = 0;
    let i = start + 1;
    for (; i < source.length; i++) {
      if (source[i] === '(') depth++;
      else if (source[i] === ')' && --depth === 0) break;
    }
    return { next: i + 1, command: arithmetic ? undefined : source.slice(start + 2, i) };
  }
  if (source[start + 1] === '{') {
    const end = source.indexOf('}', start);
    return { next: end === -1 ? source.length : end + 1 };
  }
  let i = start + 1;
  while (i < source.length && /[A-Za-z0-9_@*#?$!-]/.test(source[i])) {
    i++;
    if (!/[A-Za-z0-9_]/.test(source[i - 1])) break;
  }
  return { next: i };
}
