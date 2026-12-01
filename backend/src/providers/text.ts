// Job descriptions and emails come from outside, so everything here must be safe on hostile input: it never
// throws, and the time taken grows in line with the input size (each part of the input is read once).

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™',
  zwnj: '', zwj: '', shy: '',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m; // fromCodePoint throws on larger numbers
    }
    return NAMED[code.toLowerCase()] ?? m;
  });
}

const HIDDEN = new Set(['script', 'style', 'head', 'title', 'template']);
const BLOCKS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'tr', 'section', 'blockquote']);

/** Removes tags in a single pass. For emails, it also shows where each link really goes and ignores source line breaks. */
function stripTags(html: string, email: boolean): string {
  const out: string[] = [];
  let midLine = false; // whether the current line has any text yet
  const addText = (s: string) => {
    if (/\S/.test(s)) midLine = true;
    out.push(email ? s.replace(/[\r\n\t]+/g, ' ') : s);
  };
  const addBreak = (s = '\n') => {
    midLine = false;
    out.push(s);
  };
  let link: { href: string; start: number } | null = null;
  let pos = 0;

  while (pos < html.length) {
    const lt = html.indexOf('<', pos);
    if (lt < 0) {
      addText(html.slice(pos));
      break;
    }
    addText(html.slice(pos, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end < 0) break;
      pos = end + 3;
      continue;
    }
    if (!/[a-z/!?]/i.test(html[lt + 1] ?? '')) {
      addText('<'); // a plain "<", as in "a < b"
      pos = lt + 1;
      continue;
    }
    const gt = html.indexOf('>', lt);
    if (gt < 0) {
      addText(html.slice(lt));
      break;
    }
    const tag = html.slice(lt + 1, gt);
    pos = gt + 1;
    const closing = tag[0] === '/';
    const name = (/^\/?([a-z][a-z0-9]{0,19})(?![a-z0-9])/i.exec(tag)?.[1] ?? '').toLowerCase();

    if (!closing && HIDDEN.has(name)) {
      const close = new RegExp(`</${name}`, 'gi');
      close.lastIndex = pos;
      const found = close.exec(html);
      const end = found ? html.indexOf('>', found.index) : -1;
      if (end < 0) break;
      pos = end + 1;
    } else if (name === 'br') addBreak();
    else if (name === 'li' && !closing) addBreak('\n• ');
    else if (closing && BLOCKS.has(name)) addBreak();
    else if (email && BLOCKS.has(name) && midLine) addBreak(); // a new block starts on its own line
    else if (closing && (name === 'td' || name === 'th')) out.push(' ');
    else if (email && name === 'a') {
      if (!closing) {
        const m = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
        link = { href: (m?.[1] ?? m?.[2] ?? '').trim(), start: out.length };
      } else if (link) {
        const label = out.slice(link.start).join('').trim();
        if (/^https?:\/\//i.test(link.href) && label !== link.href) out.push(` (${link.href})`);
        link = null;
      }
    }
  }
  return out.join('');
}

function tidy(text: string): string {
  return decodeEntities(text)
    .replace(/\0/g, '') // Postgres can't store this character
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Converts a job description (possibly entity-encoded HTML) to plain text. Output is never rendered as HTML. */
export function htmlToText(input: string): string {
  let html = input;
  // Greenhouse encodes the HTML itself as entities; decode until tags appear (max 2 passes).
  for (let i = 0; i < 2 && /&lt;\/?[a-z]/i.test(html); i++) html = decodeEntities(html);
  return tidy(stripTags(html, false));
}

/** Converts an HTML email to plain text, with each link's real address after its label. Never rendered as HTML. */
export function emailHtmlToText(html: string): string {
  return tidy(stripTags(html, true));
}
