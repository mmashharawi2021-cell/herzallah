/**
 * Release notes of an update (electron-updater `UpdateInfo.releaseNotes`, from GitHub Releases), turned into plain
 * blocks the update dialog renders as text — never as HTML. Accepted shapes:
 *  - a Markdown string (#, ##, ### headings, - / * / + / 1. list items, plain lines);
 *  - an HTML string (GitHub's atom feed sends the rendered body: <h1>–<h6>, <ul>/<ol>/<li>, <p>, <br>, entities);
 *  - an array `{ version, note }[]` (`fullChangelog`: one entry per version between the installed one and the newest),
 *    shown newest first, each under its own version heading.
 * Nothing is cut: every non-empty line becomes a block.
 */
export type ReleaseNoteBlock =
  | { kind: 'version'; text: string }
  | { kind: 'heading'; level: 1 | 2 | 3; text: string; alert: boolean }
  | { kind: 'item'; depth: number; text: string; alert: boolean }
  | { kind: 'text'; text: string; alert: boolean };

export type ReleaseNotesInput = string | readonly { version?: string | null; note?: string | null }[] | null | undefined;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»',
  rarr: '→', larr: '←', bull: '•', middot: '·', times: '×', copy: '©', reg: '®', trade: '™', rlm: '‏', lrm: '‎',
  zwj: '‍', zwnj: '‌', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', check: '✓',
};

/** One pass, so `&amp;lt;` stays the text `&lt;`. Unknown entities are left as they are. */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Anything shaped like a tag (`<h2>`, `</li>`, `<br/>`, `<a href="…">`, `<details>`…) means the notes are HTML. */
const HTML_HINT = /<\/?[a-zA-Z][a-zA-Z0-9]*(?:\s[^<>]*)?\/?>/;

/** HTML → Markdown-like lines (headings → #, list items → indented "- "), tags dropped, entities decoded. */
function htmlToMarkdown(html: string): string {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|template)\b[\s\S]*?<\/\1\s*>/gi, '');
  let out = '';
  let listDepth = 0;
  let last = 0;
  const tag = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?>/g;
  let m: RegExpExecArray | null;
  // right after <li>, a <p> (GitHub's "loose" lists: <li><p>text</p></li>) must not split the item from its text
  let openItem = false;
  const text = (s: string) => {
    const t = decodeHtmlEntities(s.replace(/[\r\n\t ]+/g, ' '));
    if (t.trim()) openItem = false;
    return t;
  };
  while ((m = tag.exec(cleaned))) {
    out += text(cleaned.slice(last, m.index));
    last = tag.lastIndex;
    const closing = m[1] === '/';
    const name = m[2]!.toLowerCase();
    if (/^h[1-6]$/.test(name)) out += closing ? '\n' : `\n${'#'.repeat(Math.min(3, Number(name[1])))} `;
    else if (name === 'ul' || name === 'ol') { listDepth = Math.max(0, listDepth + (closing ? -1 : 1)); openItem = false; out += '\n'; }
    else if (name === 'li') {
      out += closing ? '\n' : `\n${'  '.repeat(Math.max(0, listDepth - 1))}- `;
      openItem = !closing;
    } else if (['p', 'div', 'br', 'hr', 'blockquote', 'pre', 'tr', 'table'].includes(name)) { if (!openItem) out += '\n'; }
    else if (name === 'td' || name === 'th') out += closing ? '' : ' ';
  }
  out += text(cleaned.slice(last));
  // a stray "<" that is not a tag (e.g. "a < b") stays text; anything still shaped like a tag is removed
  return out.replace(/<\/?[a-zA-Z][^<>]*>/g, '');
}

/** Inline Markdown → plain text: **bold**, __bold__, `code`, [text](url), ![alt](url). */
function inline(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[ \t ]+/g, ' ')
    .trim();
}

const ALERT = /(أمان|الأمان|أمني|امني|حماية|نسخ(?:ة)?\s*(?:ال)?احتياطي|النسخ الاحتياطي|احتياطية|تنبيه|تحذير|انتباه|مهم|هام|⚠|❗|security|backup|warning|important|breaking)/i;

/** Lines about security, backups or warnings: the dialog highlights them. */
export function isReleaseNoteAlert(text: string): boolean {
  return ALERT.test(text);
}

function parseText(raw: string): ReleaseNoteBlock[] {
  const source = HTML_HINT.test(raw) ? htmlToMarkdown(raw) : decodeHtmlEntities(raw);
  const blocks: ReleaseNoteBlock[] = [];
  for (const rawLine of source.replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.replace(/\t/g, '    ').replace(/\s+$/, '');
    if (!line.trim()) continue;
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) continue; // --- / *** rules
    const heading = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const text = inline(heading[2]!);
      if (text) blocks.push({ kind: 'heading', level: Math.min(3, heading[1]!.length) as 1 | 2 | 3, text, alert: isReleaseNoteAlert(text) });
      continue;
    }
    const item = /^(\s*)(?:[-*+•▪◦]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      const text = inline(item[2]!);
      if (text) blocks.push({ kind: 'item', depth: Math.min(3, Math.floor(item[1]!.length / 2)), text, alert: isReleaseNoteAlert(text) });
      continue;
    }
    const text = inline(line);
    if (text) blocks.push({ kind: 'text', text, alert: isReleaseNoteAlert(text) });
  }
  return blocks;
}

function compareVersionsDesc(a: string, b: string): number {
  const parts = (v: string) => v.replace(/^v/i, '').split(/[.+-]/).map((p) => (/^\d+$/.test(p) ? Number(p) : p));
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === y) continue;
    if (x === undefined) return 1; // 1.5.0 > 1.5.0-beta: the shorter one is newer
    if (y === undefined) return -1;
    if (typeof x === 'number' && typeof y === 'number') return y - x;
    return String(y).localeCompare(String(x));
  }
  return 0;
}

export function parseReleaseNotes(input: ReleaseNotesInput): ReleaseNoteBlock[] {
  if (!input) return [];
  if (typeof input === 'string') return parseText(input);
  if (!Array.isArray(input)) return [];
  const entries = input
    .filter((e): e is { version?: string | null; note?: string | null } => !!e && typeof e === 'object')
    .map((e, index) => ({ version: typeof e.version === 'string' ? e.version.trim() : '', note: typeof e.note === 'string' ? e.note : '', index }));
  entries.sort((a, b) => (a.version && b.version ? compareVersionsDesc(a.version, b.version) : 0) || a.index - b.index);
  const blocks: ReleaseNoteBlock[] = [];
  for (const e of entries) {
    const body = parseText(e.note);
    if (!e.version && !body.length) continue;
    if (e.version) blocks.push({ kind: 'version', text: e.version.replace(/^v/i, '') });
    blocks.push(...body);
  }
  return blocks;
}

/** One line for the notification pill: the first item or sentence (the dialog shows everything). */
export function releaseNotesSummary(blocks: readonly ReleaseNoteBlock[]): string {
  const first = blocks.find((b) => b.kind === 'item' || b.kind === 'text') ?? blocks.find((b) => b.kind === 'heading');
  return first?.text ?? '';
}
