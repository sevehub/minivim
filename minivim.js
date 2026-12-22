#!/usr/bin/env node
'use strict';
// minivim.js - a tiny vim clone with a built-in terminal pane, for PowerShell and bash scripts.
// Zero dependencies. Usage: node minivim.js [--shell=pwsh|bash] [file ...]

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const out = process.stdout;
const inp = process.stdin;

// ---------------------------------------------------------------- state
const S = {
  mode: 'NORMAL', msg: '', cmd: '',
  count: '', op: null, opn: 1, pend: '',
  reg: { text: [], lw: false },
  anchor: null, vline: false, search: '',
  syn: null, // syn: null = auto by extension
  lastFind: null, lastIns: null, lastVis: null, sw: false,   // f/t repeat, gi position, gv selection, whole-word search
  hint: '', hud: false, keys: [], hudMax: 8, // keystroke heads-up display: on/off, recent keys, max shown
};

let T, editor;

// ---------------------------------------------------------------- helpers
class Chars {
  static cls(c, big = false) { return (/\s/.test(c) ? 0 : big || /\w/.test(c) ? 1 : 2); }
}

class Words {
  static next(L, y, x, big = false) {
    const cls = (c) => Chars.cls(c, big);
    let l = L[y];
    if (x < l.length) { const k = cls(l[x]); if (k) while (x < l.length && cls(l[x]) === k) x++; }
    for (;;) {
      while (x < l.length && cls(l[x]) === 0) x++;
      if (x < l.length) return [y, x];
      if (y >= L.length - 1) return [y, l.length];
      y++; x = 0; l = L[y];
      if (l.length === 0) return [y, 0];
    }
  }

  static prev(L, y, x, big = false) {
    const cls = (c) => Chars.cls(c, big);
    for (;;) {
      if (x === 0) {
        if (y === 0) return [0, 0];
        y--; x = L[y].length;
        if (x === 0) return [y, 0];
      }
      x--;
      const l = L[y];
      if (cls(l[x]) === 0) continue;
      const k = cls(l[x]);
      while (x > 0 && cls(l[x - 1]) === k) x--;
      return [y, x];
    }
  }

  static end(L, y, x, big = false) {
    const cls = (c) => Chars.cls(c, big);
    x++;
    for (;;) {
      const l = L[y];
      while (x < l.length && cls(l[x]) === 0) x++;
      if (x < l.length) break;
      if (y >= L.length - 1) return [y, Math.max(0, l.length - 1)];
      y++; x = 0;
    }
    const l = L[y], k = cls(l[x]);
    while (x + 1 < l.length && cls(l[x + 1]) === k) x++;
    return [y, x];
  }

  static prevEnd(L, y, x, big = false) {
    const cls = (c) => Chars.cls(c, big);
    let l = L[y];
    if (x < l.length && cls(l[x]) !== 0) { const k = cls(l[x]); while (x >= 0 && cls(l[x]) === k) x--; }
    for (;;) {
      if (x < 0) {
        if (y === 0) return [0, 0];
        y--; l = L[y]; x = l.length - 1;
        if (x < 0) return [y, 0];
        continue;
      }
      if (cls(l[x]) !== 0) return [y, x];
      x--;
    }
  }
}

// ---------------------------------------------------------------- buffers
class Document {
  constructor() {
    this.lines = [''];
    this.file = null;
    this.dirty = false;
    this.undo = [];
    this.redo = [];
  }
}

class View {
  constructor() {
    this.cy = 0;
    this.cx = 0;
    this.want = 0;
    this.top = 0;
    this.left = 0;
  }
}

class Workspace {
  constructor() {
    this.entries = [{ doc: new Document(), view: new View() }];
    this.active = 0;
    this.alternate = -1;
  }

  current() { return this.entries[this.active]; }
  get(index) { return this.entries[index]; }
  list() { return this.entries; }
  size() { return this.entries.length; }
  currentIndex() { return this.active; }
  alternateIndex() { return this.alternate; }

  add() {
    this.alternate = this.active;
    this.entries.push({ doc: new Document(), view: new View() });
    this.active = this.entries.length - 1;
    return this.active;
  }

  switchTo(index) {
    if (index < 0 || index >= this.entries.length || index === this.active) return false;
    this.alternate = this.active;
    this.active = index;
    return true;
  }

  removeCurrent() {
    const index = this.active;
    this.entries.splice(index, 1);
    if (this.alternate === index) this.alternate = -1;
    else if (this.alternate > index) this.alternate--;
    this.active = Math.min(index, this.entries.length - 1);
  }

  resetCurrent() { this.entries[this.active] = { doc: new Document(), view: new View() }; }

  anyDirty() { return this.entries.some(({ doc }) => doc.dirty); }
}

const stateFields = {
  lines: 'doc', file: 'doc', dirty: 'doc', undo: 'doc', redo: 'doc',
  cy: 'view', cx: 'view', want: 'view', top: 'view', left: 'view',
};
Object.defineProperties(S, Object.fromEntries(Object.entries(stateFields).map(([field, part]) => [field, {
  enumerable: true,
  get() { return editor.workspace.current()[part][field]; },
  set(value) { editor.workspace.current()[part][field] = value; },
}])));

// ---------------------------------------------------------------- ranges and PowerShell filters

// ---------------------------------------------------------------- motions
class Motions {
  // returns {y, x, lw?, inc?, keep?} or null
  static resolve(k, n, raw, ctx, big = false) {
    const { lines: L, y, x, want, lastFind } = ctx;
    switch (k) {
      case 'h': case 'LEFT': case 'BS': return { y, x: Math.max(0, x - n) };
      case 'l': case 'RIGHT': case ' ': return { y, x: Math.min(L[y].length, x + n) };
      case 'j': case 'DOWN': return { y: Math.min(L.length - 1, y + n), x: want, lw: true, keep: true };
      case 'k': case 'UP': return { y: Math.max(0, y - n), x: want, lw: true, keep: true };
      case 'C-d': return { y: Math.min(L.length - 1, y + 10), x: want, lw: true, keep: true };
      case 'C-u': return { y: Math.max(0, y - 10), x: want, lw: true, keep: true };
      case '0': case 'HOME': return { y, x: 0 };
      case '^': return { y, x: L[y].search(/\S|$/) };
      case '$': case 'END': return { y, x: Math.max(0, L[y].length - 1), inc: true };
      case 'w': { let p = [y, x]; for (let i = 0; i < n; i++) p = Words.next(L, p[0], p[1], big); return { y: p[0], x: p[1] }; }
      case 'b': { let p = [y, x]; for (let i = 0; i < n; i++) p = Words.prev(L, p[0], p[1], big); return { y: p[0], x: p[1] }; }
      case 'e': { let p = [y, x]; for (let i = 0; i < n; i++) p = Words.end(L, p[0], p[1], big); return { y: p[0], x: p[1], inc: true }; }
      case 'G': { const ty = raw ? Math.min(L.length - 1, raw - 1) : L.length - 1; return { y: ty, x: L[ty].search(/\S|$/), lw: true }; }
      case 'gg': { const ty = raw ? Math.min(L.length - 1, raw - 1) : 0; return { y: ty, x: L[ty].search(/\S|$/), lw: true }; }
      case '}': return Motions.paragraph(L, y, 1, n);
      case '{': return Motions.paragraph(L, y, -1, n);
      case '%': return Motions.matchMotion(L, y, x);
      case 'W': case 'B': case 'E': return Motions.resolve(k.toLowerCase(), n, raw, ctx, true);
      case 'ge': case 'gE': {
        let p = [y, x]; for (let i = 0; i < n; i++) p = Words.prevEnd(L, p[0], p[1], k === 'gE'); return { y: p[0], x: p[1], inc: true };
      }
      case 'g_': { const ty = Math.min(L.length - 1, y + n - 1); let e = L[ty].length - 1; while (e > 0 && /\s/.test(L[ty][e])) e--; return { y: ty, x: Math.max(0, e), inc: true }; }
      case 'gj': return Motions.resolve('j', n, raw, ctx, big);
      case 'gk': return Motions.resolve('k', n, raw, ctx, big);
      case 'g0': return Motions.resolve('0', n, raw, ctx, big);
      case 'g^': return Motions.resolve('^', n, raw, ctx, big);
      case 'g$': return Motions.resolve('$', n, raw, ctx, big);
      case '_': case '+': case '-': {
        const ty = Math.max(0, Math.min(L.length - 1, k === '-' ? y - n : k === '+' ? y + n : y + n - 1));
        return { y: ty, x: L[ty].search(/\S|$/), lw: true };
      }
      case ';': return lastFind ? Motions.findChar(L, y, x, lastFind.t, lastFind.ch, n, true) : null;
      case ',': return lastFind ? Motions.findChar(L, y, x, { f: 'F', F: 'f', t: 'T', T: 't' }[lastFind.t], lastFind.ch, n, true) : null;
      default: return k.length === 3 && k[0] === '@' ? Motions.findChar(L, y, x, k[1], k[2], n, false) : null;   // '@' + f/F/t/T + char
    }
  }

  static findChar(L, y, x0, k, ch, n, rep) {
    const l = L[y], fwd = k === 'f' || k === 't';
    let x = x0;
    if (rep && (k === 't' || k === 'T')) x += fwd ? 1 : -1;
    for (let i = 0; i < n; i++) {
      x = fwd ? l.indexOf(ch, x + 1) : (x > 0 ? l.lastIndexOf(ch, x - 1) : -1);
      if (x < 0) return null;
    }
    if (k === 't') x--; else if (k === 'T') x++;
    return { y, x, inc: fwd };
  }

  static paragraph(L, y0, dir, n) {
    const last = L.length - 1, blank = (i) => L[i].trim() === '';
    const inb = (v) => v >= 0 && v <= last;
    let y = y0;
    for (let i = 0; i < n; i++) {
      while (inb(y + dir) && blank(y)) y += dir;
      while (inb(y + dir) && !blank(y)) y += dir;
    }
    if (dir > 0 && y === last && !blank(y)) return { y, x: L[y].length };
    return { y, x: 0 };
  }

  static matchBracket(L, y, x) {
    const c = L[y][x];
    const open = { '(': ')', '[': ']', '{': '}' }, close = { ')': '(', ']': '[', '}': '{' };
    const fwd = c in open, a = fwd ? c : close[c], b = fwd ? open[c] : c, d = fwd ? 1 : -1;
    let depth = 0, py = y, px = x;
    for (;;) {
      px += d;
      while (px < 0 || px >= L[py].length) {
        py += d;
        if (py < 0 || py >= L.length) return null;
        px = fwd ? 0 : L[py].length - 1;
      }
      const ch = L[py][px];
      if (ch === (fwd ? a : b)) depth++;
      else if (ch === (fwd ? b : a)) { if (depth === 0) return { y: py, x: px }; depth--; }
    }
  }

  static matchMotion(L, y, x) {
    const l = L[y];
    while (x < l.length && !'()[]{}'.includes(l[x])) x++;
    if (x >= l.length) return null;
    const m = Motions.matchBracket(L, y, x);
    return m && { y: m.y, x: m.x, inc: true };
  }
}

// ---------------------------------------------------------------- ranges / operators
class Ranges {
  static order(a, b) { return (a.y < b.y || (a.y === b.y && a.x <= b.x)) ? [a, b] : [b, a]; }

  static get(a, b, lw, inc) {
    [a, b] = Ranges.order(a, b);
    if (lw) return { y1: a.y, y2: b.y, lw: true };
    return { y1: a.y, x1: a.x, y2: b.y, x2: b.x + (inc ? 1 : 0) };
  }

  static extract(L, r) {
    if (r.lw) return L.slice(r.y1, r.y2 + 1);
    if (r.y1 === r.y2) return [L[r.y1].slice(r.x1, r.x2)];
    const o = [L[r.y1].slice(r.x1)];
    for (let i = r.y1 + 1; i < r.y2; i++) o.push(L[i]);
    o.push(L[r.y2].slice(0, r.x2));
    return o;
  }

  static forMotion(L, cur, m) {
    const [a, b] = Ranges.order(cur, m);
    if (m.lw) return { y1: a.y, y2: b.y, lw: true };
    if (!m.inc && b.x === 0 && b.y > a.y) {
      const y2 = b.y - 1;
      if (a.x <= L[a.y].search(/\S|$/)) return { y1: a.y, y2, lw: true };
      return { y1: a.y, x1: a.x, y2, x2: L[y2].length };
    }
    return { y1: a.y, x1: a.x, y2: b.y, x2: b.x + (m.inc ? 1 : 0) };
  }
}

// ---------------------------------------------------------------- text objects

class TextObjects {
  // Innermost open/close pair around the cursor (cursor on a bracket counts as inside it).
  static findPair(open, close, ctx) {
    const { lines: L, y, x } = ctx;
    let o = null;
    if (L[y][x] === open) o = { y, x };
    else {
      let py = y, px = x - 1, depth = 0;
      for (;;) {
        while (px < 0) { if (--py < 0) return null; px = L[py].length - 1; }
        const c = L[py][px];
        if (c === close) depth++;
        else if (c === open) { if (depth === 0) { o = { y: py, x: px }; break; } depth--; }
        px--;
      }
    }
    let qy = o.y, qx = o.x + 1, depth = 0;
    for (;;) {
      while (qx >= L[qy].length) { if (++qy >= L.length) return null; qx = 0; }
      const c = L[qy][qx];
      if (c === open) depth++;
      else if (c === close) { if (depth === 0) return { o, c: { y: qy, x: qx } }; depth--; }
      qx++;
    }
  }

  static bracket(kind, open, close, ctx) {
    const p = TextObjects.findPair(open, close, ctx);
    if (!p) return null;
    const L = ctx.lines, o = p.o, c = p.c;
    if (kind === 'a') return { y1: o.y, x1: o.x, y2: c.y, x2: c.x + 1 };
    // a block whose brackets sit on their own lines keeps those lines (like vim's diB)
    if (c.y > o.y && o.x + 1 >= L[o.y].length && L[c.y].slice(0, c.x).trim() === '') {
      if (c.y === o.y + 1) return { y1: o.y, x1: L[o.y].length, y2: o.y, x2: L[o.y].length };
      return { y1: o.y + 1, y2: c.y - 1, lw: true };
    }
    return { y1: o.y, x1: o.x + 1, y2: c.y, x2: c.x };
  }

  // i' i" i` : the quoted string around the cursor, or the next one on the line. a-variants take surrounding blanks.
  static quote(kind, q, ctx) {
    const { lines: L, y, x } = ctx, l = L[y], pos = [];
    for (let i = 0; i < l.length; i++) {
      if (l[i] === '\\') { i++; continue; }
      if (l[i] === q) pos.push(i);
    }
    let pair = null;
    for (let i = 0; i + 1 < pos.length; i += 2) {
      if ((x >= pos[i] && x <= pos[i + 1]) || pos[i] > x) { pair = [pos[i], pos[i + 1]]; break; }
    }
    if (!pair) return null;
    if (kind === 'i') return { y1: y, x1: pair[0] + 1, y2: y, x2: pair[1] };
    let a = pair[0], b = pair[1] + 1;
    if (/\s/.test(l[b] || '')) while (b < l.length && /\s/.test(l[b])) b++;
    else while (a > 0 && /\s/.test(l[a - 1])) a--;
    return { y1: y, x1: a, y2: y, x2: b };
  }

  static word(kind, big, ctx) {
    const { lines: L, y, x } = ctx, l = L[y];
    if (!l.length) return { y1: y, x1: 0, y2: y, x2: 0 };
    const c = (ch) => (big ? (/\s/.test(ch) ? 0 : 1) : Chars.cls(ch));
    const k = c(l[x]);
    let a = x, b = x + 1;
    while (a > 0 && c(l[a - 1]) === k) a--;
    while (b < l.length && c(l[b]) === k) b++;
    if (kind === 'a') {
      if (k !== 0) {
        let e = b;
        while (e < l.length && c(l[e]) === 0) e++;
        if (e > b) b = e; else while (a > 0 && c(l[a - 1]) === 0) a--;
      } else if (b < l.length) {
        const k2 = c(l[b]);
        while (b < l.length && c(l[b]) === k2) b++;
      }
    }
    return { y1: y, x1: a, y2: y, x2: b };
  }

  static para(kind, ctx) {
    const { lines: L, y } = ctx, blank = (y) => L[y].trim() === '', bl = blank(y);
    let a = y, b = y;
    while (a > 0 && blank(a - 1) === bl) a--;
    while (b < L.length - 1 && blank(b + 1) === bl) b++;
    if (kind === 'a') {
      if (b < L.length - 1) { b++; while (b < L.length - 1 && blank(b + 1) === blank(b)) b++; }
      else if (a > 0) { a--; while (a > 0 && blank(a - 1) === blank(a)) a--; }
    }
    return { y1: a, y2: b, lw: true };
  }

  // it / at: the innermost HTML/XML element around the cursor. Void elements, self-closing tags and comments are skipped.
  static tag(kind, ctx) {
    const { lines: L, y, x } = ctx, offs = [];
    let text = '';
    for (let y = 0; y < L.length; y++) { offs.push(text.length); text += L[y] + '\n'; }
    const pos = offs[y] + x;
    const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;
    const re = /<!--[\s\S]*?-->|<(\/?)([A-Za-z][\w:.-]*)(?:\s(?:"[^"]*"|'[^']*'|[^<>"'])*)?>/g;
    const stack = [], pairs = [];
    let m;
    while ((m = re.exec(text))) {
      if (m[0].startsWith('<!--') || m[0].endsWith('/>') || (!m[1] && VOID.test(m[2]))) continue;
      if (!m[1]) { stack.push({ name: m[2].toLowerCase(), s: m.index, e: m.index + m[0].length }); continue; }
      let i = stack.length - 1;
      while (i >= 0 && stack[i].name !== m[2].toLowerCase()) i--;
      if (i < 0) continue;
      const o = stack[i];
      stack.length = i;
      pairs.push({ os: o.s, oe: o.e, cs: m.index, ce: m.index + m[0].length });
    }
    let best = null;
    for (const p of pairs) if (p.os <= pos && pos < p.ce && (!best || p.ce - p.os < best.ce - best.os)) best = p;
    if (!best) return null;
    const toYX = (o) => { let y = 0; while (y + 1 < offs.length && offs[y + 1] <= o) y++; return { y, x: o - offs[y] }; };
    const a = toYX(kind === 'i' ? best.oe : best.os), b = toYX(kind === 'i' ? best.cs : best.ce);
    return { y1: a.y, x1: a.x, y2: b.y, x2: b.x };
  }

  // kind is 'i' (inner) or 'a' (around); ch is the object key. null when there is no such object here.
  static find(kind, ch, ctx) {
    switch (ch) {
      case 'w': return TextObjects.word(kind, false, ctx);
      case 'W': return TextObjects.word(kind, true, ctx);
      case "'": case '"': case '`': return TextObjects.quote(kind, ch, ctx);
      case '(': case ')': case 'b': return TextObjects.bracket(kind, '(', ')', ctx);
      case '[': case ']': return TextObjects.bracket(kind, '[', ']', ctx);
      case '{': case '}': case 'B': return TextObjects.bracket(kind, '{', '}', ctx);
      case '<': case '>': return TextObjects.bracket(kind, '<', '>', ctx);
      case 't': return TextObjects.tag(kind, ctx);
      case 'p': return TextObjects.para(kind, ctx);
      default: return null;
    }
  }

}

// gu gU g~ g? on a range.
// * # g* g# : search for the word under (or after) the cursor; * and # match whole words only.
class Search {
  // Next occurrence of p in l at/after `from` (dir > 0) or at/before `from` (dir < 0), honouring whole-word mode.
  static occurrence(l, p, from, dir, whole) {
    let x = dir > 0 ? l.indexOf(p, from) : (from >= 0 ? l.lastIndexOf(p, from) : -1);
    while (x >= 0) {
      if (!whole || (!/\w/.test(l[x - 1] || '') && !/\w/.test(l[x + p.length] || ''))) return x;
      x = dir > 0 ? l.indexOf(p, x + 1) : (x > 0 ? l.lastIndexOf(p, x - 1) : -1);
    }
    return -1;
  }
}

// ---------------------------------------------------------------- shells (PowerShell and bash)
const IS_WIN = process.platform === 'win32';

class ErrorList {
  constructor() { this.errs = []; this.index = -1; }

  clear() { this.errs = []; this.index = -1; }

  scan(lines, cwd) {
    this.errs = [];
    const seen = new Set();
    for (const l of lines) {
      let m = /^(.+?): line (\d+):/.exec(l), col = 0;
      if (!m) { m = /^(.+?):(\d+):(\d+): (?:error|warning|note)/.exec(l); if (m) col = +m[3] - 1; }
      if (!m) { m = /At (.+?):(\d+) char:(\d+)/.exec(l); if (m) col = +m[3] - 1; }
      if (!m) continue;
      const file = path.resolve(cwd, m[1]);
      const key = file + ':' + m[2];
      if (seen.has(key) || !fs.existsSync(file)) continue;
      seen.add(key);
      this.errs.push({ file, y: +m[2] - 1, x: Math.max(0, col) });
    }
    this.index = -1;
    return this.errs;
  }

  next(dir) {
    if (!this.errs.length) return null;
    this.index = (this.index + dir + this.errs.length) % this.errs.length;
    return this.errs[this.index];
  }
}

class Pane {
  constructor(notify, getEnv, onErrorScan, onMessage) {
    this.open = false; this.focus = false; this.h = 10; this.lines = []; this.partial = false;
    this.input = ''; this.cur = 0; this.cwd = process.cwd(); this.proc = null; this.hist = []; this.hi = 0;
    this.runStart = null; this.shell = '';
    this.notify = notify; this.getEnv = getEnv; this.onErrorScan = onErrorScan; this.onMessage = onMessage;
    this.errors = new ErrorList();
    this.pwshBackend = new PwshBackend(this); this.bashBackend = new BashBackend(this);
    this.runningBackend = null;
  }

  get busy() { return !!this.proc; }
  get backend() { return this.shell === 'bash' ? this.bashBackend : this.pwshBackend; }
  setShell(name) { this.shell = name; }
  backendFor(name) { return name === 'bash' ? this.bashBackend : this.pwshBackend; }

  feed(text) {
    const s = text.toString().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '').replace(/\t/g, '    ');
    const endsNL = s.endsWith('\n');
    const parts = s.split('\n');
    if (endsNL) parts.pop();
    parts.forEach((p, i) => {
      if (i === 0 && this.partial) this.lines[this.lines.length - 1] += p;
      else this.lines.push(p);
    });
    if (parts.length) this.partial = !endsNL;
    if (this.lines.length > 2000) this.lines.splice(0, this.lines.length - 2000);
    this.notify();
  }

  handleKey(k) {
    switch (k) {
      case 'ESC': this.focus = false; return;
      case 'ENTER': {
        const c = this.input; this.input = ''; this.cur = 0;
        if (this.proc) { this.lines.push('> ' + c); try { this.proc.stdin.write(c + '\n'); } catch {} return; }
        if (c.trim()) this.hist.push(c);
        this.hi = this.hist.length;
        this.run(c); return;
      }
      case 'BS': if (this.cur > 0) { this.input = this.input.slice(0, this.cur - 1) + this.input.slice(this.cur); this.cur--; } return;
      case 'DEL': this.input = this.input.slice(0, this.cur) + this.input.slice(this.cur + 1); return;
      case 'LEFT': this.cur = Math.max(0, this.cur - 1); return;
      case 'RIGHT': this.cur = Math.min(this.input.length, this.cur + 1); return;
      case 'HOME': case 'C-a': this.cur = 0; return;
      case 'END': case 'C-e': this.cur = this.input.length; return;
      case 'UP': if (this.hi > 0) { this.hi--; this.input = this.hist[this.hi]; this.cur = this.input.length; } return;
      case 'DOWN':
        if (this.hi < this.hist.length - 1) { this.hi++; this.input = this.hist[this.hi]; }
        else { this.hi = this.hist.length; this.input = ''; }
        this.cur = this.input.length; return;
      case 'C-c': if (this.proc) this.interrupt(); else { this.input = ''; this.cur = 0; } return;
      case 'C-l': this.clear(); return;
      case 'C-u': this.input = this.input.slice(this.cur); this.cur = 0; return;
      case 'TAB': this.input = this.input.slice(0, this.cur) + '  ' + this.input.slice(this.cur); this.cur += 2; return;
      default:
        if (k.length >= 1 && !/^[A-Z]{2,}$/.test(k) && !k.startsWith('C-')) {
          this.input = this.input.slice(0, this.cur) + k + this.input.slice(this.cur); this.cur += k.length;
        }
    }
  }

  run(cmd) {
    this.partial = false;
    this.lines.push(`${path.basename(this.cwd) || this.cwd}$ ${cmd}`);
    if (!cmd.trim()) return;
    if (cmd.trim() === 'clear' || cmd.trim() === 'cls') { this.clear(); return; }
    this.runStart = null;
    this.backend.exec(this, cmd);
  }

  clear() { this.lines = []; }

  complete(code, onDone, cwd) {
    if (cwd) this.cwd = cwd;
    if (code) this.lines.push(`[exit ${code}]`);
    this.partial = false; this.proc = null; this.runningBackend = null;
    if (onDone) onDone(code);
    if (this.runStart !== null) {
      const found = this.errors.scan(this.lines.slice(this.runStart), this.cwd);
      this.runStart = null;
      this.onErrorScan(found);
    }
    this.notify();
  }

  interrupt() { (this.runningBackend || this.backend).interrupt(); }
  dispose() { this.pwshBackend.dispose(); this.bashBackend.dispose(); }
}

class PwshBackend {
  constructor(pane) { this.pane = pane; this.name = 'pwsh'; this.strictStderr = true; this.exe = null; }

  executable() {
    if (this.exe !== null) return this.exe;
    this.exe = '';
    for (const e of ['pwsh', 'powershell']) {
      try {
        const r = spawnSync(e, ['-NoLogo', '-NoProfile', '-Command', '1'], { stdio: 'ignore', timeout: 10000 });
        if (r.status === 0) { this.exe = e; break; }
      } catch {}
    }
    return this.exe;
  }

  available() { return !!this.executable(); }

  dryRun(arg) {
    const m = /^-(whatif|confirm)(?:\s+(.*))?$/i.exec(arg);
    return { args: m ? m[2] : arg, mode: m && m[1].toLowerCase() === 'confirm' ? 'confirm' : 'whatif' };
  }

  scriptLabel(mode) { return ({ whatif: 'dryrun -WhatIf', confirm: 'dryrun -Confirm' })[mode] || 'run'; }

  exec(pane, cmd) {
    const m = cmd.trim().match(/^(?:cd|sl|set-location)(?:\s+(.*))?$/i);
    if (m) {
      const d = path.resolve(pane.cwd, (m[1] || os.homedir()).replace(/^["']|["']$/g, ''));
      try { if (fs.statSync(d).isDirectory()) pane.cwd = d; else pane.lines.push('cd: not a directory'); }
      catch { pane.lines.push('cd: no such directory'); }
      return;
    }
    const ps = this.executable();
    const p = ps
      ? spawn(ps, ['-NoLogo', '-NoProfile', ...PwshBackend.EP, '-Command', cmd], { cwd: pane.cwd, env: pane.getEnv() })
      : spawn(cmd, { shell: true, cwd: pane.cwd, env: pane.getEnv() });
    this.attach(pane, p);
  }

  runScript(pane, spec, mode, onDone) {
    let argv;
    if (mode) {
      // The preference variable is inherited by the script and by every cmdlet it calls,
      // so scripts do not need [CmdletBinding(SupportsShouldProcess)] for this to work.
      const pre = mode === 'whatif' ? '$WhatIfPreference = $true; ' : "$ConfirmPreference = 'Low'; ";
      argv = ['-NoLogo', '-NoProfile', ...PwshBackend.EP, '-Command', `${pre}& '${spec.abs.replace(/'/g, "''")}' ${spec.args || ''}`];
    } else {
      argv = ['-NoLogo', '-NoProfile', ...PwshBackend.EP, '-File', spec.abs, ...PwshBackend.splitArgs(spec.args)];
    }
    const done = mode === 'whatif' ? () => PwshBackend.whatIfSummary(pane) : onDone;
    this.attach(pane, spawn(this.executable(), argv, { cwd: spec.cwd, env: spec.env }), done);
    return true;
  }

  filterSync(cmd, input) {
    const wrapped = /\$input\b/i.test(cmd) ? cmd : '$input | ' + cmd;
    const opts = { input, cwd: this.pane.cwd, env: this.pane.getEnv(), encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024 };
    const ps = this.executable();
    if (!ps) return this.result(spawnSync(wrapped, { ...opts, shell: true }));
    const enc = IS_WIN
      ? 'try{[Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)}catch{};' : '';
    return this.result(spawnSync(ps, ['-NoLogo', '-NoProfile', ...PwshBackend.EP, '-Command', enc + wrapped], opts));
  }

  result(r) {
    if (r.error) return { err: r.error.code === 'ETIMEDOUT' ? 'Timed out after 30 s' : r.error.message };
    const e = (r.stderr || '').trim();
    if (r.status !== 0 || (e && this.strictStderr)) return { err: e || `exit ${r.status}` };
    if (e) { this.pane.open = true; for (const l of e.split(/\r?\n/)) this.pane.lines.push(l); }
    let t = (r.stdout || '').replace(/\r\n/g, '\n').replace(/\t/g, '  ');
    if (t.endsWith('\n')) t = t.slice(0, -1);
    return { lines: t === '' && !(r.stdout || '').length ? [] : t.split('\n') };
  }

  interrupt() {
    const p = this.pane.proc;
    if (!p) return;
    if (IS_WIN) spawn('taskkill', ['/pid', String(p.pid), '/T', '/F']);
    else p.kill('SIGINT');
  }

  dispose() {}

  attach(pane, p, onDone) {
    pane.proc = p; pane.runningBackend = this;
    p.stdout.on('data', (d) => pane.feed(d));
    p.stderr.on('data', (d) => pane.feed(d));
    p.on('error', (e) => { pane.lines.push('error: ' + e.message); pane.proc = null; pane.runningBackend = null; pane.notify(); });
    p.on('close', (code) => pane.complete(code, onDone));
  }

  static splitArgs(s) { return (s || '').match(/"[^"]*"|\S+/g)?.map((a) => a.replace(/^"|"$/g, '')) || []; }

  static whatIfSummary(pane) {
    const n = pane.lines.slice(pane.runStart || 0).filter((l) => /^What if:/i.test(l)).length;
    pane.lines.push(n
      ? `[dry run finished: ${n} action(s) simulated, nothing was changed by those; native commands and .NET calls are not simulated]`
      : '[dry run finished: no "What if:" lines seen - the script may not use cmdlets that support -WhatIf, so it may have no preview]');
  }

  static get EP() { return IS_WIN ? ['-ExecutionPolicy', 'Bypass'] : []; }
}

class BashBackend {
  constructor(pane) {
    this.pane = pane; this.name = 'bash'; this.strictStderr = false;
    this.availableState = null; this.p = null; this.busy = false; this.buf = ''; this.done = null;
  }

  available() {
    if (this.availableState !== null) return this.availableState;
    this.availableState = false;
    try { if (spawnSync('bash', ['-c', 'exit 0'], { stdio: 'ignore', timeout: 10000 }).status === 0) this.availableState = true; } catch {}
    return this.availableState;
  }

  exec(pane, cmd) { return this.send(cmd, null, pane.getEnv()); }

  runScript(pane, spec, mode, onDone) {
    const f = BashBackend.shq(spec.abs.replace(/\\/g, '/'));
    const cmd = mode === 'check'
      ? `bash -n ${f} && echo '[bash -n: syntax ok]'; if command -v shellcheck >/dev/null 2>&1; then shellcheck -f gcc ${f} && echo '[shellcheck: no findings]'; else echo '[shellcheck not installed - only the syntax was checked]'; fi`
      : `${mode === 'env' ? 'DRY_RUN=1 ' : ''}${BashBackend.interp(f, spec.shebangLine)} ${spec.args || ''}`;
    return this.send(cmd, onDone, spec.env);
  }

  filterSync(cmd, input) {
    const opts = { input, cwd: this.pane.cwd, env: this.pane.getEnv(), encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024 };
    if (!this.available()) return { err: 'bash not found on PATH' };
    return this.result(spawnSync('bash', ['-c', cmd], opts));
  }

  result(r) {
    if (r.error) return { err: r.error.code === 'ETIMEDOUT' ? 'Timed out after 30 s' : r.error.message };
    const e = (r.stderr || '').trim();
    if (r.status !== 0) return { err: e || `exit ${r.status}` };
    if (e) { this.pane.open = true; for (const l of e.split(/\r?\n/)) this.pane.lines.push(l); }
    let t = (r.stdout || '').replace(/\r\n/g, '\n').replace(/\t/g, '  ');
    if (t.endsWith('\n')) t = t.slice(0, -1);
    return { lines: t === '' && !(r.stdout || '').length ? [] : t.split('\n') };
  }

  interrupt() {
    if (!this.busy || !this.p) return;
    const r = spawnSync('pkill', ['-INT', '-P', String(this.p.pid)], { stdio: 'ignore' });
    if (r.error || r.status !== 0) { try { this.p.kill('SIGKILL'); } catch {} }
  }

  dispose() { if (this.p) { try { this.p.kill('SIGKILL'); } catch {} } }

  send(cmd, onDone, env) {
    if (!this.available()) { this.pane.onMessage('bash not found on PATH'); return false; }
    if (this.pane.proc) { this.pane.onMessage('A command is still running (focus the pane, Ctrl-C)'); return false; }
    this.ensure(env);
    this.busy = true; this.done = onDone || null;
    this.pane.proc = this.p; this.pane.runningBackend = this; this.pane.partial = false;
    const file = (env.MINIVIM_FILE || '').replace(/\\/g, '/');
    const pre = `export MINIVIM_FILE=${BashBackend.shq(file)} MINIVIM_LINE=${env.MINIVIM_LINE} MINIVIM_COL=${env.MINIVIM_COL}; `;
    this.p.stdin.write(`{ ${pre}${cmd}\n}; printf '\\001MV%d:%s\\n' "$?" "$(pwd -W 2>/dev/null || pwd)"\n`);
    return true;
  }

  ensure(env) {
    if (this.p) return;
    const p = spawn('bash', ['--norc', '--noprofile'], { cwd: this.pane.cwd, env });
    this.p = p; this.buf = '';
    p.stdout.on('data', (d) => this.markerParser(d));
    p.stderr.on('data', (d) => this.markerParser(d));
    p.stdin.on('error', () => {});
    p.on('error', (e) => { this.pane.lines.push('error: ' + e.message); this.pane.notify(); });
    p.on('close', () => {
      if (this.p !== p) return;
      this.p = null;
      if (this.busy) {
        this.busy = false; this.done = null; this.pane.proc = null; this.pane.runningBackend = null; this.pane.partial = false;
        this.pane.lines.push('[shell ended - a new one starts with the next command]');
      }
      this.pane.notify();
    });
    // stderr joins stdout so output stays in order; a trap keeps Ctrl-C from ending the session.
    p.stdin.write('exec 2>&1; trap : INT\n');
  }

  markerParser(data) {
    this.buf += data.toString();
    for (;;) {
      const i = this.buf.indexOf('\x01');
      if (i < 0) { if (this.buf) this.pane.feed(this.buf); this.buf = ''; return; }
      if (i > 0) { this.pane.feed(this.buf.slice(0, i)); this.buf = this.buf.slice(i); }
      const m = /^\x01MV(\d+):([^\n]*)\n/.exec(this.buf);
      if (!m) { if (this.buf.length > 4096) { this.pane.feed(this.buf); this.buf = ''; } return; }
      this.buf = this.buf.slice(m[0].length);
      this.complete(parseInt(m[1], 10), m[2]);
    }
  }

  complete(code, cwd) {
    this.busy = false;
    const done = this.done; this.done = null;
    this.pane.complete(code, done, cwd);
  }

  static shq(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

  static interp(f, line) {
    const m = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(line || '');
    if (m) {
      const isEnv = path.basename(m[1]) === 'env';
      const name = path.basename(isEnv ? m[2] || '' : m[1]);
      if (name && !/^(ba|z|k|da|a)?sh$/.test(name)) return isEnv ? `env ${BashBackend.shq(m[2])} ${f}` : `${BashBackend.shq(m[1])} ${f}`;
    }
    return `bash ${f}`;
  }

  dryRun(arg) {
    const m = /^-env(?:\s+(.*))?$/i.exec(arg);
    return { args: m ? m[1] : arg, mode: m ? 'env' : 'check' };
  }

  scriptLabel(mode) { return ({ check: 'dryrun', env: 'dryrun -env' })[mode] || 'run'; }
}

// The shell behind the pane and the filters: --shell=, :shell, the first file given, else the platform default.
function sameFile(a, b) {
  const n = (f) => (IS_WIN ? path.resolve(f).toLowerCase() : path.resolve(f));
  return !!a && !!b && n(a) === n(b);
}

// ---------------------------------------------------------------- ex commands
// Ctrl-Q: quits like :q on a clean buffer; on a modified one it arms for 3 s, and a second Ctrl-Q quits like :q!.
const QUIT_MSG = 'Unsaved changes: Ctrl-Q again to discard, Ctrl-S to save';

class QuitGuard {
  constructor(editor) { this.editor = editor; this.armed = false; this.timer = null; }

  disarm() {
    if (!this.armed) return;
    this.armed = false; clearTimeout(this.timer);
    if (S.msg === QUIT_MSG) S.msg = '';
  }

  ctrlQ() {
    if (this.armed || !this.editor.anyDirty()) { this.editor.quit(); return; }
    this.armed = true; S.msg = QUIT_MSG;
    this.timer = setTimeout(() => { this.disarm(); this.editor.invalidate(); }, 3000);
    if (this.timer.unref) this.timer.unref();
  }
}

class StartupHint {
  constructor(editor) { this.editor = editor; this.timer = null; }
  start() {
    S.hint = 'Ctrl-Q to quit';
    this.timer = setTimeout(() => { S.hint = ''; this.editor.invalidate(); }, 5000);
    if (this.timer.unref) this.timer.unref();
  }
}

class ExCommands {
  constructor(editor) {
    this.editor = editor;
    this.registry = new Map();
    const add = (names, handler) => names.forEach((name) => this.registry.set(name, handler));
    add(['w', 'w!'], (a, { y1, y2 }) => { if (a.startsWith('!')) this.editor.sendRange(y1, y2, a.slice(1).trim()); else this.editor.save(a || S.file); });
    add(['wa', 'wall'], () => this.editor.saveAll());
    add(['r', 'read'], (a, { rp }) => { if (a.startsWith('!')) this.editor.readCmd(rp.has ? rp.y2 : S.cy, a.slice(1).trim()); else this.editor.readFile(rp.has ? rp.y2 : S.cy, a); });
    add(['q', 'qa', 'qall'], () => { if (this.editor.anyDirty()) S.msg = 'No write since last change (add ! to override)'; else this.editor.quit(); });
    add(['q!', 'qa!'], () => this.editor.quit());
    add(['wq', 'x'], (a) => {
      if (this.editor.save(a || S.file)) {
        if (this.editor.anyDirty()) { S.msg = 'Other buffers have unsaved changes (:wqa saves all)'; return; }
        this.editor.quit();
      }
    });
    add(['wqa', 'xa'], () => { if (this.editor.saveAll()) this.editor.quit(); });
    add(['e', 'edit'], (a) => { if (a) this.editor.openFile(a); else S.msg = 'Usage: :e file'; });
    add(['e!'], () => { if (S.file) this.editor.load(S.file); });
    add(['enew', 'new'], () => this.editor.newBuf());
    add(['bn', 'bnext'], () => this.editor.bufGo((this.editor.workspace.currentIndex() + 1) % this.editor.workspace.size()));
    add(['bp', 'bprev', 'bN'], () => this.editor.bufGo((this.editor.workspace.currentIndex() - 1 + this.editor.workspace.size()) % this.editor.workspace.size()));
    add(['b', 'buffer'], (a) => {
      let i = -1;
      if (a === '#') i = this.editor.workspace.alternateIndex();
      else if (/^\d+$/.test(a)) i = parseInt(a, 10) - 1;
      else if (a) i = this.editor.workspace.list().findIndex((_, j) => this.editor.bufName(j).toLowerCase().includes(a.toLowerCase()));
      if (i < 0 || i >= this.editor.workspace.size()) S.msg = 'No such buffer: ' + (a || '(none)'); else this.editor.bufGo(i);
    });
    add(['bd', 'bdelete'], () => this.editor.bufDelete(false));
    add(['bd!', 'bdelete!'], () => this.editor.bufDelete(true));
    add(['ls', 'buffers', 'files'], () => {
      S.msg = this.editor.workspace.list().map((_, i) => `${i === this.editor.workspace.currentIndex() ? '*' : ''}${i + 1}:${this.editor.bufName(i)}${this.editor.bufDirty(i) ? '+' : ''}`).join('  ');
    });
    add(['term', 'terminal'], (a) => { this.editor.pane.open = true; this.editor.pane.focus = true; if (a) this.editor.pane.run(a); });
    add(['termclose', 'tclose'], () => { this.editor.pane.open = false; this.editor.pane.focus = false; });
    add(['hud'], (a) => {
      if (/^\d+$/.test(a)) {
        this.editor.hud.toggle(true);
        S.hudMax = Math.max(1, Math.min(20, parseInt(a, 10)));
        this.editor.hud.max = S.hudMax;
        S.msg = `HUD on, last ${S.hudMax} key(s)`;
      } else this.editor.hud.toggle(a === 'on' ? true : a === 'off' ? false : undefined);
    });
    add(['run'], (a) => this.editor.runFile(a));
    add(['dryrun', 'dry'], (a) => this.editor.dryRun(a));
    add(['shell'], (a) => {
      if (a === 'pwsh' || a === 'bash') {
        if (this.editor.pane.busy) { S.msg = 'A process is still running'; return; }
        this.editor.pane.setShell(a); S.msg = 'pane shell: ' + a;
      } else S.msg = 'pane shell: ' + this.editor.paneShell().name + '  (:shell pwsh|bash)';
    });
    add(['cn'], () => this.editor.errJump(1));
    add(['cp'], () => this.editor.errJump(-1));
    add(['syntax', 'syn'], (a) => { S.syn = a === 'off' ? false : a === 'on' ? true : null; });
    add(['resize'], (a) => { const n = parseInt(a, 10); if (n > 2) this.editor.pane.h = n; });
  }

  parseRange(c) {
    const last = S.lines.length - 1;
    const clampY = (n) => Math.max(0, Math.min(last, n));
    const addr = (s) => {
      if (s === '.') return S.cy;
      if (s === '$') return last;
      if (s === "'<") return S.vs ? clampY(S.vs.y1) : S.cy;
      if (s === "'>") return S.vs ? clampY(S.vs.y2) : S.cy;
      return clampY(parseInt(s, 10) - 1);
    };
    if (c[0] === '%') return { has: true, y1: 0, y2: last, rest: c.slice(1) };
    const m = /^('<|'>|\.|\$|\d+)(?:,('<|'>|\.|\$|\d+))?/.exec(c);
    if (!m) return { has: false, rest: c };
    const a = addr(m[1]), b = m[2] ? addr(m[2]) : a;
    return { has: true, y1: Math.min(a, b), y2: Math.max(a, b), rest: c.slice(m[0].length) };
  }

  execute(c) {
    c = c.trim();
    if (!c) return;
    const rp = this.parseRange(c);
    c = rp.rest.trim();
    if (rp.has && !c) { S.cy = rp.y2; S.cx = this.editor.firstNB(); this.editor.clamp(); S.want = S.cx; return; }
    if (c[0] === '!') {
      const cmd = c.slice(1).trim();
      if (rp.has) { this.editor.filterRange(rp.y1, rp.y2, cmd); return; }
      T.open = true; T.focus = true; T.run(cmd); return;
    }
    const [name, ...rest] = c.split(/\s+/);
    const arg = rest.join(' ');
    const ctx = { rp, y1: rp.has ? rp.y1 : 0, y2: rp.has ? rp.y2 : S.lines.length - 1 };
    const handler = this.registry.get(name);
    if (handler) { handler(arg, ctx); return; }
    if (/^\d+$/.test(name)) { S.cy = Math.max(0, Math.min(S.lines.length - 1, parseInt(name, 10) - 1)); S.cx = this.editor.firstNB(); this.editor.clamp(); return; }
    S.msg = 'Not an editor command: ' + c;
  }
}

// ---------------------------------------------------------------- mode handlers
class NormalMode {
  constructor() { this.name = 'NORMAL'; }
  handle(editor, k) {
  if (S.pend === 'r') {
    S.pend = '';
    if (k.length === 1) {
      const l = editor.cur();
      if (S.cx < l.length) { editor.snap(); S.lines[S.cy] = l.slice(0, S.cx) + k + l.slice(S.cx + 1); }
    }
    S.count = ''; return;
  }
  if (/^[fFtT]$/.test(S.pend)) {                       // f/F/t/T waiting for its character
    const t = S.pend;
    S.pend = '';
    if (k.length !== 1) { S.op = null; S.count = ''; return; }
    S.lastFind = { t, ch: k }; k = '@' + t + k;
  } else if (S.pend === 'oi' || S.pend === 'oa') {      // operator + i/a waiting for the object key
    const kind = S.pend[1], op = S.op;
    S.pend = ''; S.op = null; S.count = '';
    const r = k.length === 1 ? TextObjects.find(kind, k, { lines: S.lines, y: S.cy, x: S.cx }) : null;
    if (r) editor.doOp(op, r); else S.msg = 'No such text object here';
    return;
  }
  if (S.pend === 'g') {                                 // g + key becomes the two-character command 'gx'
    S.pend = '';
    if (k.length !== 1) { S.op = null; S.count = ''; return; }
    if (!S.op && (k === 't' || k === 'T')) { S.count = ''; editor.bufGo(k === 't' ? (editor.workspace.currentIndex() + 1) % editor.workspace.size() : (editor.workspace.currentIndex() - 1 + editor.workspace.size()) % editor.workspace.size()); return; }
    k = 'g' + k;
  }
  if (k === 'ESC') { S.op = null; S.count = ''; S.pend = ''; return; }
  if (/^[1-9]$/.test(k) || (k === '0' && S.count)) { S.count += k; return; }
  const raw = S.count ? parseInt(S.count, 10) : 0;
  const n = raw || 1;
  if (k === 'g') { S.pend = 'g'; return; }
  if (k === 'f' || k === 'F' || k === 't' || k === 'T') { S.pend = k; return; }
  if (S.op && (k === 'i' || k === 'a')) { S.pend = 'o' + k; return; }

  if (S.op) {
    const op = S.op, tot = S.opn * n;
    S.op = null; S.count = '';
    if (k === op || (op.length === 2 && k === op[1])) {   // dd, guu, gUU, g~~, g??
      const y2 = Math.min(S.lines.length - 1, S.cy + tot - 1);
      editor.doOp(op, { y1: S.cy, y2, lw: true }); return;
    }
    let m;
    if (op === 'c' && k === 'w' && Chars.cls(editor.cur()[S.cx] || ' ')) {
      let p = [S.cy, S.cx];
      for (let i = 0; i < tot; i++) p = Words.end(S.lines, p[0], i === 0 ? p[1] - 1 : p[1]);
      m = { y: p[0], x: p[1], inc: true };
    } else {
      m = Motions.resolve(k, tot, raw, editor.motionCtx());
      // dw on the last word of a line stops at the end of that line instead of joining the next one
      if (m && (k === 'w' || k === 'W') && m.y > S.cy) m = { y: m.y - 1, x: S.lines[m.y - 1].length };
    }
    if (!m) return;
    editor.doOp(op, Ranges.forMotion(S.lines, { y: S.cy, x: S.cx }, m));
    return;
  }

  S.count = '';
  switch (k) {
    case 'i': editor.snap(); editor.enterInsert(); return;
    case 'a': editor.snap(); if (editor.cur().length) S.cx++; editor.enterInsert(); return;
    case 'I': editor.snap(); S.cx = editor.firstNB(); editor.enterInsert(); return;
    case 'A': editor.snap(); S.cx = editor.cur().length; editor.enterInsert(); return;
    case 'o': case 'O': {
      editor.snap();
      const ind = editor.cur().match(/^\s*/)[0];
      const at = k === 'o' ? S.cy + 1 : S.cy;
      S.lines.splice(at, 0, ind); S.cy = at; S.cx = ind.length;
      editor.enterInsert(); return;
    }
    case 'x': case 'DEL':
      if (editor.cur().length) editor.doOp('d', { y1: S.cy, x1: S.cx, y2: S.cy, x2: Math.min(editor.cur().length, S.cx + n) });
      return;
    case 'X':
      if (S.cx > 0) editor.doOp('d', { y1: S.cy, x1: Math.max(0, S.cx - n), y2: S.cy, x2: S.cx });
      return;
    case 'D': editor.doOp('d', { y1: S.cy, x1: S.cx, y2: S.cy, x2: editor.cur().length }); return;
    case 'C': editor.doOp('c', { y1: S.cy, x1: S.cx, y2: S.cy, x2: editor.cur().length }); return;
    case 's': editor.doOp('c', { y1: S.cy, x1: S.cx, y2: S.cy, x2: Math.min(editor.cur().length, S.cx + n) }); return;
    case 'S': editor.doOp('c', { y1: S.cy, y2: Math.min(S.lines.length - 1, S.cy + n - 1), lw: true }); return;
    case 'Y': editor.doOp('y', { y1: S.cy, y2: Math.min(S.lines.length - 1, S.cy + n - 1), lw: true }); return;
    case 'd': case 'y': case 'c': S.op = k; S.opn = n; return;
    case 'p': editor.paste(true); return;
    case 'P': editor.paste(false); return;
    case 'u': editor.undo(n); return;
    case 'C-r': editor.redo(n); return;
    case 'r': S.pend = 'r'; return;
    case 'J':
      if (S.cy < S.lines.length - 1) {
        editor.snap();
        const a = editor.cur().replace(/\s+$/, ''), b = S.lines[S.cy + 1].trimStart();
        S.cx = a.length;
        S.lines.splice(S.cy, 2, a + (b ? ' ' : '') + b);
        editor.clamp();
      }
      return;
    case 'v': case 'V': S.mode = 'VISUAL'; S.vline = k === 'V'; S.anchor = { y: S.cy, x: S.cx }; return;
    case ':': S.mode = 'COMMAND'; S.cmd = ''; return;
    case '/': S.mode = 'SEARCH'; S.cmd = ''; return;
    case 'n': editor.findNext(1); return;
    case 'N': editor.findNext(-1); return;
    case 'gi': {
      editor.snap();
      if (S.lastIns) { S.cy = Math.min(S.lines.length - 1, S.lastIns.y); S.cx = Math.min(editor.cur().length, S.lastIns.x); }
      editor.enterInsert(); return;
    }
    case 'gI': editor.snap(); S.cx = 0; editor.enterInsert(); return;
    case 'gv':
      if (S.lastVis) {
        S.mode = 'VISUAL'; S.vline = S.lastVis.vl; S.anchor = { ...S.lastVis.a };
        S.cy = Math.min(S.lines.length - 1, S.lastVis.c.y); S.cx = S.lastVis.c.x; editor.clamp();
      }
      return;
    case 'gJ':
      if (S.cy < S.lines.length - 1) { editor.snap(); const a = editor.cur(); S.cx = a.length; S.lines.splice(S.cy, 2, a + S.lines[S.cy + 1]); editor.clamp(); }
      return;
    case 'gu': case 'gU': case 'g~': case 'g?': S.op = k; S.opn = n; return;
    case 'gp': case 'gP':
      editor.paste(k === 'gp');
      if (S.reg.lw) { S.cy = Math.min(S.lines.length - 1, S.cy + S.reg.text.length); S.cx = 0; } else if (S.reg.text.length === 1) S.cx++;
      editor.clamp(); S.want = S.cx; return;
    case 'ga': {
      const c = editor.cur()[S.cx];
      S.msg = c ? `<${c}> ${c.codePointAt(0)}, Hex ${c.codePointAt(0).toString(16).padStart(2, '0')}` : 'NUL';
      return;
    }
    case '*': case '#': editor.searchWord(k === '*' ? 1 : -1, true); return;
    case 'g*': case 'g#': editor.searchWord(k === 'g*' ? 1 : -1, false); return;
    case '~': {
      const l = editor.cur();
      if (l.length) { const e = Math.min(l.length, S.cx + n); editor.caseOp('g~', { y1: S.cy, x1: S.cx, y2: S.cy, x2: e }); S.cx = Math.min(l.length - 1, e); S.want = S.cx; }
      return;
    }
    case 'C-c': S.msg = 'Ctrl-Q or :q to quit'; return;
    default: editor.move(k, n, raw);
  }
  }
}

class InsertMode {
  constructor() { this.name = 'INSERT'; }
  handle(editor, k) {
  const l = editor.cur();
  switch (k) {
    case 'ESC': S.lastIns = { y: S.cy, x: S.cx }; S.mode = 'NORMAL'; S.cx = Math.max(0, S.cx - 1); editor.clamp(); S.want = S.cx; return;
    case 'ENTER': {
      const ind = l.match(/^\s*/)[0];
      S.lines.splice(S.cy, 1, l.slice(0, S.cx), ind + l.slice(S.cx));
      S.cy++; S.cx = ind.length; return;
    }
    case 'BS':
      if (S.cx > 0) { S.lines[S.cy] = l.slice(0, S.cx - 1) + l.slice(S.cx); S.cx--; }
      else if (S.cy > 0) {
        const p = S.lines[S.cy - 1];
        S.lines.splice(S.cy - 1, 2, p + l); S.cy--; S.cx = p.length;
      }
      return;
    case 'DEL':
      if (S.cx < l.length) S.lines[S.cy] = l.slice(0, S.cx) + l.slice(S.cx + 1);
      else if (S.cy < S.lines.length - 1) S.lines.splice(S.cy, 2, l + S.lines[S.cy + 1]);
      return;
    case 'TAB': S.lines[S.cy] = l.slice(0, S.cx) + '  ' + l.slice(S.cx); S.cx += 2; return;
    case 'LEFT': S.cx = Math.max(0, S.cx - 1); return;
    case 'RIGHT': S.cx = Math.min(l.length, S.cx + 1); return;
    case 'UP': S.cy = Math.max(0, S.cy - 1); editor.clamp(); return;
    case 'DOWN': S.cy = Math.min(S.lines.length - 1, S.cy + 1); editor.clamp(); return;
    case 'HOME': S.cx = 0; return;
    case 'END': S.cx = l.length; return;
    default:
      if (!/^[A-Z]{2,}$/.test(k) && !k.startsWith('C-')) {
        S.lines[S.cy] = l.slice(0, S.cx) + k + l.slice(S.cx); S.cx += k.length;
      }
  }
  }
}

class VisualMode {
  constructor() { this.name = 'VISUAL'; }
  handle(editor, k) {
  if (/^[fFtT]$/.test(S.pend)) { const t = S.pend; S.pend = ''; if (k.length !== 1) return; S.lastFind = { t, ch: k }; k = '@' + t + k; }
  if (S.pend === 'g') { S.pend = ''; if (k.length !== 1) return; k = 'g' + k; }
  if (k === 'ESC' || (k === 'v' && !S.vline) || (k === 'V' && S.vline)) { S.mode = 'NORMAL'; S.count = ''; return; }
  if (k === 'v') { S.vline = false; return; }
  if (k === 'V') { S.vline = true; return; }
  if (/^[1-9]$/.test(k) || (k === '0' && S.count)) { S.count += k; return; }
  if (k === 'g') { S.pend = 'g'; return; }
  if (k === 'f' || k === 'F' || k === 't' || k === 'T') { S.pend = k; return; }
  const raw = S.count ? parseInt(S.count, 10) : 0;
  const n = raw || 1;
  S.count = '';
  if (k.length === 1 && 'dyxcDXY'.includes(k)) {
    const lw = S.vline || /[DXY]/.test(k);
    const r = Ranges.get(S.anchor, { y: S.cy, x: S.cx }, lw, true);
    if (!lw && S.lines[r.y2].length === 0 && r.y2 < S.lines.length - 1) { r.y2++; r.x2 = 0; }   // ending on an empty line includes its newline
    S.mode = 'NORMAL';
    editor.doOp(k === 'x' || k === 'D' || k === 'X' ? 'd' : k.toLowerCase(), r);
    return;
  }
  if (k === 'gu' || k === 'gU' || k === 'g~' || k === 'g?' || k === 'u' || k === 'U' || k === '~') {
    const op = k.length === 2 ? k : k === 'u' ? 'gu' : k === 'U' ? 'gU' : 'g~';
    const r = Ranges.get(S.anchor, { y: S.cy, x: S.cx }, S.vline, true);
    S.mode = 'NORMAL'; editor.caseOp(op, r); return;
  }
  if (k === 'o') {
    const t = { y: S.cy, x: S.cx };
    S.cy = S.anchor.y; S.cx = S.anchor.x; S.anchor = t; return;
  }
  if (k === ':') {
    const [a, b] = Ranges.order(S.anchor, { y: S.cy, x: S.cx });
    S.vs = { y1: a.y, y2: b.y };
    S.mode = 'COMMAND'; S.cmd = "'<,'>"; return;
  }
  editor.move(k, n, raw);
  }
}

class CommandLineMode {
  constructor(name) { this.name = name; }
  handle(editor, k) {
  if (k === 'ESC' || (k === 'BS' && !S.cmd)) { S.mode = 'NORMAL'; S.cmd = ''; return; }
  if (k === 'BS') { S.cmd = S.cmd.slice(0, -1); return; }
  if (k === 'ENTER') {
    const c = S.cmd, m = S.mode;
    S.cmd = ''; S.mode = 'NORMAL';
    if (m === 'SEARCH') { if (c) { S.search = c; S.sw = false; } editor.findNext(1); } else editor.exCommands.execute(c);
    return;
  }
  if (k.length >= 1 && !/^[A-Z]{2,}$/.test(k) && !k.startsWith('C-')) S.cmd += k;
}
}

function onKey(k) { return editor.handleKey(k); }

// ---------------------------------------------------------------- input parsing
class KeyParser {
  static parse(s) {
    const ks = [];
    const map = { A: 'UP', B: 'DOWN', C: 'RIGHT', D: 'LEFT', H: 'HOME', F: 'END', '3~': 'DEL', '1~': 'HOME', '4~': 'END', '7~': 'HOME', '8~': 'END', '15~': 'F5', '17~': 'F6', Q: 'F2', '12~': 'F2' };
    for (let i = 0; i < s.length;) {
      const c = s[i];
      if (c === '\x1b') {
        if (s[i + 1] === '[' || s[i + 1] === 'O') {
          let j = i + 2;
          while (j < s.length && !/[A-Za-z~]/.test(s[j])) j++;
          const seq = s.slice(i + 2, j + 1);
          i = j + 1;
          ks.push(map[seq] || 'UNKNOWN');
          continue;
        }
        ks.push('ESC'); i++; continue;
      }
      const code = c.charCodeAt(0);
      if (code === 13 || code === 10) ks.push('ENTER');
      else if (code === 127 || code === 8) ks.push('BS');
      else if (code === 9) ks.push('TAB');
      else if (code < 32) ks.push('C-' + String.fromCharCode(code + 96));
      else { const ch = String.fromCodePoint(s.codePointAt(i)); ks.push(ch); i += ch.length; continue; }
      i++;
    }
    return ks;
  }
}

// ---------------------------------------------------------------- rendering
// ---------------------------------------------------------------- keystroke HUD
const HUD_NAMES = { ESC: 'Esc', ENTER: 'Enter', BS: 'Bksp', TAB: 'Tab', DEL: 'Del', UP: 'Up', DOWN: 'Down',
  LEFT: 'Left', RIGHT: 'Right', HOME: 'Home', END: 'End', ' ': 'Spc', UNKNOWN: '?' };
// Keycap colours by the mode that was active when the key was pressed.
const HUD_COLORS = { NORMAL: '\x1b[44;97m', INSERT: '\x1b[42;30m', VISUAL: '\x1b[45;97m', COMMAND: '\x1b[43;30m', SEARCH: '\x1b[46;30m' };
function keyLabel(k) {
  if (HUD_NAMES[k]) return HUD_NAMES[k];
  return k.startsWith('C-') ? '^' + k.slice(2).toUpperCase() : k;
}

class Hud {
  constructor(editor) { this.editor = editor; this.keys = editor.state.keys; this.max = editor.state.hudMax; this.timer = null; }

  toggle(on) {
    S.hud = on === undefined ? !S.hud : on;
    S.keys = []; this.keys = S.keys;
    S.msg = 'HUD ' + (S.hud ? 'on' : 'off');
  }

  record(k) {
    this.keys = S.keys;
    this.max = S.hudMax;
    this.keys.push({ t: keyLabel(k), m: S.mode });
    if (this.keys.length > this.max) this.keys.splice(0, this.keys.length - this.max);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { S.keys = []; this.keys = S.keys; this.editor.invalidate(); }, 2500);
    if (this.timer.unref) this.timer.unref();
  }

  compose(base, C) {
    const room = C - base.length - 2;
    const caps = [];
    let used = 0;
    for (let i = S.keys.length - 1; i >= 0; i--) {
      const w = S.keys[i].t.length + 3;
      if (used + w > room) break;
      used += w; caps.unshift(S.keys[i]);
    }
    if (!caps.length) return base;
    const styled = caps.map((k) => (HUD_COLORS[k.m] || '\x1b[7m') + ' ' + k.t + ' \x1b[0m').join(' ');
    return base + ' '.repeat(C - 1 - base.length - (used - 1)) + styled;
  }
}

const PS_KW = new Set(['if', 'elseif', 'else', 'foreach', 'for', 'while', 'do', 'until', 'switch', 'function', 'filter',
  'param', 'begin', 'process', 'end', 'return', 'break', 'continue', 'try', 'catch', 'finally', 'throw', 'trap', 'in',
  'class', 'enum', 'using', 'exit', 'workflow']);
const C_GRAY = '\x1b[90m', C_GREEN = '\x1b[32m', C_CYAN = '\x1b[36m', C_YELLOW = '\x1b[33m';
const C_MAGENTA = '\x1b[35m', C_BLUE = '\x1b[94m', C_RED = '\x1b[31m';

// Per-character colour codes for one PowerShell line; inBlock carries <# ... #> state across lines.
class PowerShellHighlighter {
  static colorize(line, inBlock) {
    const col = new Array(line.length).fill('');
    let i = 0;
    while (i < line.length) {
      if (inBlock) {
        const e = line.indexOf('#>', i);
        const to = e < 0 ? line.length : e + 2;
        col.fill(C_GRAY, i, to); i = to;
        if (e >= 0) inBlock = false;
        continue;
      }
      const c = line[i], rest = line.slice(i);
      if (c === '<' && line[i + 1] === '#') { col.fill(C_GRAY, i, i + 2); i += 2; inBlock = true; continue; }
      if (c === '#') { col.fill(C_GRAY, i); break; }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < line.length) {
          if (c === '"' && line[j] === '`') { j += 2; continue; }
          if (line[j] === c) { if (c === "'" && line[j + 1] === "'") { j += 2; continue; } break; }
          j++;
        }
        col.fill(C_GREEN, i, Math.min(line.length, j + 1)); i = j + 1; continue;
      }
      if (c === '$') {
        const m = /^\$(?:\{[^}]*\}|[\w:?^$]+)/.exec(rest);
        if (m) { col.fill(C_CYAN, i, i + m[0].length); i += m[0].length; continue; }
      }
      if (/[A-Za-z]/.test(c) && (i === 0 || !/[\w\-$]/.test(line[i - 1]))) {
        let m = /^[A-Za-z]\w*(?:-[A-Za-z]\w*)+/.exec(rest);
        if (m) { col.fill(C_YELLOW, i, i + m[0].length); i += m[0].length; continue; }
        m = /^[A-Za-z]\w*/.exec(rest);
        if (PS_KW.has(m[0].toLowerCase())) col.fill(C_MAGENTA, i, i + m[0].length);
        i += m[0].length; continue;
      }
      if (c === '-' && /[A-Za-z]/.test(line[i + 1] || '') && (i === 0 || /[\s(]/.test(line[i - 1]))) {
        const m = /^-\w+/.exec(rest);
        col.fill(C_BLUE, i, i + m[0].length); i += m[0].length; continue;
      }
      if (/\d/.test(c) && !/\w/.test(line[i - 1] || '')) {
        const m = /^\d[\d.]*/.exec(rest);
        col.fill(C_RED, i, i + m[0].length); i += m[0].length; continue;
      }
      i++;
    }
    return { col, inBlock };
  }
}

const SH_KW = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'in',
  'function', 'select', 'time', 'coproc']);
const SH_OPEN = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', '{', '!']);  // a command follows
const SH_BI = new Set(['echo', 'cd', 'export', 'local', 'readonly', 'declare', 'typeset', 'unset', 'set', 'shift', 'return',
  'exit', 'source', '.', 'eval', 'exec', 'read', 'printf', 'test', 'trap', 'alias', 'let', 'break', 'continue', 'pushd',
  'popd', 'wait', 'kill', 'umask', 'getopts', 'shopt', 'command', 'builtin', 'type', 'mapfile', 'readarray']);

// Per-character colour codes for one shell line. st carries an open heredoc ({term, strip}) across lines.
class ShellHighlighter {
  static colorize(line, st) {
    const col = new Array(line.length).fill('');
    if (st) {
      col.fill(C_GREEN);
      return { col, inBlock: (st.strip ? line.trim() : line) === st.term ? false : st };
    }
    let heredoc = false, cmdPos = true, i = 0;
    while (i < line.length) {
      const c = line[i], rest = line.slice(i);
      if (c === '\\') { i += 2; continue; }
      if (c === '#' && (i === 0 || /[\s;&|(]/.test(line[i - 1]))) { col.fill(C_GRAY, i); break; }
      if (c === "'") {
        const j = line.indexOf("'", i + 1), e = j < 0 ? line.length : j + 1;
        col.fill(C_GREEN, i, e); i = e; cmdPos = false; continue;
      }
      if (c === '"') {
        let j = i + 1;
        while (j < line.length && line[j] !== '"') { if (line[j] === '\\') j++; j++; }
        const e = Math.min(line.length, j + 1);
        col.fill(C_GREEN, i, e);
        const re = /\$(?:\{[^}]*\}|\(|[A-Za-z_]\w*|[0-9@*#?!$-])/g, inner = line.slice(i, e);
        let m;
        while ((m = re.exec(inner))) col.fill(C_CYAN, i + m.index, i + m.index + m[0].length);
        i = e; cmdPos = false; continue;
      }
      if (c === '$') {
        const m = /^\$(?:\{[^}]*\}|\(\(?|[A-Za-z_]\w*|[0-9@*#?!$-])/.exec(rest);
        if (m) { col.fill(C_CYAN, i, i + m[0].length); i += m[0].length; cmdPos = false; continue; }
      }
      if (c === '`') { col.fill(C_YELLOW, i, i + 1); i++; continue; }
      if (c === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
        const m = /^<<(-?)\s*(['"]?)([A-Za-z_]\w*)\2/.exec(rest);
        if (m) { heredoc = { term: m[3], strip: !!m[1] }; col.fill(C_MAGENTA, i, i + m[0].length); i += m[0].length; continue; }
      }
      if (/[;&|(]/.test(c)) { cmdPos = true; i++; continue; }
      if (/\s/.test(c)) { i++; continue; }
      const m = /^[^\s;&|()<>'"$`#\\]+/.exec(rest);
      if (!m) { i++; continue; }
      const w = m[0];
      const asg = /^[A-Za-z_]\w*\+?=/.exec(w);
      if (asg && cmdPos) { col.fill(C_CYAN, i, i + asg[0].length); i += asg[0].length; continue; }   // NAME=value, then keep scanning
      if (SH_KW.has(w) && cmdPos) { col.fill(C_MAGENTA, i, i + w.length); cmdPos = SH_OPEN.has(w); }
      else if (w === '{') { cmdPos = true; }
      else if (w === '[[' || w === ']]' || w === '[' || w === ']') { col.fill(C_YELLOW, i, i + w.length); cmdPos = false; }
      else if (SH_BI.has(w) && cmdPos) { col.fill(C_YELLOW, i, i + w.length); cmdPos = false; }
      else if (/^--?[A-Za-z]/.test(w) && !cmdPos) { col.fill(C_BLUE, i, i + w.length); }
      else if (/^\d+$/.test(w)) { col.fill(C_RED, i, i + w.length); cmdPos = false; }
      else if (SH_OPEN.has(w)) { cmdPos = true; }
      else { cmdPos = false; }
      i += w.length;
    }
    return { col, inBlock: heredoc };
  }
}

class Renderer {
  constructor(stream) { this.out = stream; }

  draw(editor) {
  const R = this.out.rows || 24, C = this.out.columns || 80;
  const th = editor.pane.open ? Math.max(3, Math.min(editor.pane.h, R - 6)) : 0;
  const bl = editor.workspace.size() > 1 ? 1 : 0;
  const eh = Math.max(1, R - 2 - bl - (editor.pane.open ? th + 1 : 0));
  editor.clamp();

  const gw = String(S.lines.length).length + 1;
  const tw = Math.max(1, C - gw);
  if (S.cy < S.top) S.top = S.cy;
  if (S.cy >= S.top + eh) S.top = S.cy - eh + 1;
  if (S.cx < S.left) S.left = S.cx;
  if (S.cx >= S.left + tw) S.left = S.cx - tw + 1;

  const rows = [];
  if (bl) rows.push(this.bufLine(C, editor));
  const kind = editor.fileKind();
  const syn = S.syn === null ? !!kind : S.syn;
  const Highlighter = kind === 'bash' ? ShellHighlighter : PowerShellHighlighter;
  let blk = false;
  if (syn && S.lines.length <= 5000) for (let y = 0; y < S.top; y++) blk = Highlighter.colorize(S.lines[y], blk).inBlock;
  for (let i = 0; i < eh; i++) {
    const y = S.top + i;
    if (y >= S.lines.length) { rows.push('\x1b[34m~\x1b[0m'); continue; }
    const num = String(y + 1).padStart(gw - 1) + ' ';
    const seg = S.lines[y].slice(S.left, S.left + tw);
    let cols = [];
    if (syn) { const r = Highlighter.colorize(S.lines[y], blk); cols = r.col; blk = r.inBlock; }
    rows.push('\x1b[90m' + num + '\x1b[0m' + this.paint(y, seg, cols));
  }

  let termCur = null;
  if (editor.pane.open) {
    const title = ` TERMINAL  ${editor.pane.cwd}${editor.pane.proc ? '  [running]' : ''}${editor.pane.focus ? '  (Esc: back to editor)' : '  (Ctrl-W: focus)'} `;
    rows.push('\x1b[7m' + (editor.pane.focus ? '\x1b[1m' : '') + title.slice(0, C).padEnd(C) + '\x1b[0m');
    const show = editor.pane.lines.slice(-(th - 1));
    while (show.length < th - 1) show.unshift('');
    for (const l of show) rows.push(l.slice(0, C));
    const prompt = editor.pane.proc ? '> ' : editor.shortCwd() + '$ ';
    const full = prompt + editor.pane.input;
    const off = Math.max(0, prompt.length + editor.pane.cur - (C - 1));
    rows.push('\x1b[32m' + full.slice(off, off + C - 1).replace(prompt, '\x1b[32m' + prompt + '\x1b[0m') + '\x1b[0m');
    termCur = { r: eh + 1 + th + bl, c: prompt.length + editor.pane.cur - off + 1 };
  }

  const left = ` ${S.mode}${S.mode === 'VISUAL' && S.vline ? ' LINE' : ''}  [${editor.workspace.currentIndex() + 1}/${editor.workspace.size()}] ${S.file || "[No Name]"}${S.dirty ? ' [+]' : ''}`;
  const right = `${S.count}${S.op || ''}  ${S.cy + 1}:${S.cx + 1}  ${Math.round(((S.cy + 1) / S.lines.length) * 100)}% `;
  rows.push('\x1b[7m' + (left + ' '.repeat(Math.max(1, C - left.length - right.length)) + right).slice(0, C) + '\x1b[0m');
  const base = (S.mode === 'COMMAND' ? ':' + S.cmd : S.mode === 'SEARCH' ? '/' + S.cmd : S.msg || S.hint).slice(0, C - 1);
  rows.push(S.hud ? editor.hud.compose(base, C) : base);

  let cr, cc;
  if (editor.pane.focus && editor.pane.open) { cr = termCur.r; cc = termCur.c; }
  else if (S.mode === 'COMMAND' || S.mode === 'SEARCH') { cr = R; cc = Math.min(C, S.cmd.length + 2); }
  else { cr = S.cy - S.top + 1 + bl; cc = gw + S.cx - S.left + 1; }

  this.out.write('\x1b[?25l\x1b[H' + rows.map((r) => r + '\x1b[K').join('\r\n') + `\x1b[${cr};${Math.max(1, cc)}H\x1b[?25h`);
  }

  bufLine(C, editor) {
    const entries = editor.workspace.list();
    const items = entries.map((_, i) => ({ t: ` ${i + 1}:${editor.bufName(i)}${editor.bufDirty(i) ? '+' : ''} `, cur: i === editor.workspace.currentIndex() }));
    const width = (a, b) => items.slice(a, b + 1).reduce((n, it) => n + it.t.length, 0);
    let s = 0, used = 0, o = '';
    const current = editor.workspace.currentIndex();
    while (s < current && width(s, current) > C) s++;
    for (let i = s; i < items.length; i++) {
      if (used + items[i].t.length > C) break;
      used += items[i].t.length;
      o += (items[i].cur ? '\x1b[7m' : '\x1b[90m') + items[i].t + '\x1b[0m';
    }
    return o;
  }

  paint(y, seg, cols) {
    let o = '', prev = '';
    for (let j = 0; j < seg.length; j++) {
      const x = S.left + j;
      const code = (S.mode === 'VISUAL' && this.inSel(y, x) ? '\x1b[7m' : '') + (cols[x] || '');
      if (code !== prev) { o += '\x1b[0m' + code; prev = code; }
      o += seg[j];
    }
    return o + (prev ? '\x1b[0m' : '');
  }

  inSel(y, x) {
    const [a, b] = Ranges.order(S.anchor, { y: S.cy, x: S.cx });
    if (y < a.y || y > b.y) return false;
    if (S.vline) return true;
    if (y === a.y && x < a.x) return false;
    if (y === b.y && x > b.x) return false;
    return true;
  }

}

// ---------------------------------------------------------------- main
class Editor {
  constructor(state, workspace, output) {
    this.state = state;
    this.workspace = workspace;
    this.pendingRender = false;
    this.renderer = new Renderer(output);
    this.pane = new Pane(
      () => this.invalidate(),
      () => this.menv(),
      (errs) => { this.state.msg = errs.length ? `${errs.length} error location(s) - :cn / :cp to jump` : ''; },
      (message) => { this.state.msg = message; },
    );
    this.modes = new Map([
      ['NORMAL', new NormalMode()], ['INSERT', new InsertMode()], ['VISUAL', new VisualMode()],
      ['COMMAND', new CommandLineMode('COMMAND')], ['SEARCH', new CommandLineMode('SEARCH')],
    ]);
    this.hud = new Hud(this);
    this.quitGuard = new QuitGuard(this);
    this.startupHint = new StartupHint(this);
    this.exCommands = new ExCommands(this);
    this.cleaned = false;
  }

  get mode() { return this.state.mode; }
  set mode(value) { this.state.mode = value; }
  get register() { return this.state.reg; }
  get search() { return this.state.search; }
  set search(value) { this.state.search = value; }
  get sw() { return this.state.sw; }
  set sw(value) { this.state.sw = value; }
  get lastFind() { return this.state.lastFind; }
  set lastFind(value) { this.state.lastFind = value; }
  get lastIns() { return this.state.lastIns; }
  set lastIns(value) { this.state.lastIns = value; }
  get lastVis() { return this.state.lastVis; }
  set lastVis(value) { this.state.lastVis = value; }

  quit() { process.exit(0); }

  cur() { return S.lines[S.cy]; }
  firstNB() { return this.cur().search(/\S|$/); }
  shortCwd() { return path.basename(this.pane.cwd) || this.pane.cwd; }
  bufName(i) { const f = this.workspace.get(i).doc.file; return f ? path.basename(f) : '[No Name]'; }
  bufDirty(i) { return this.workspace.get(i).doc.dirty; }
  anyDirty() { return this.workspace.anyDirty(); }

  bufGo(i) {
    if (!this.workspace.switchTo(i)) return;
    S.mode = 'NORMAL'; S.op = null; S.count = ''; S.pend = '';
    this.clamp();
  }

  resetBuf() { this.workspace.resetCurrent(); }
  newBuf() { this.workspace.add(); S.mode = 'NORMAL'; }

  openFile(f) {
    const i = this.workspace.list().findIndex((entry) => sameFile(entry.doc.file, f));
    if (i >= 0) { this.bufGo(i); return; }
    if (!S.file && !S.dirty && S.lines.length === 1 && S.lines[0] === '') { this.load(f); return; }
    this.newBuf(); this.load(f);
  }

  bufDelete(force) {
    if (S.dirty && !force) { S.msg = 'No write since last change (add ! to override)'; return; }
    if (this.workspace.size() === 1) { this.resetBuf(); return; }
    this.workspace.removeCurrent();
    S.mode = 'NORMAL'; this.clamp();
  }

  saveAll() {
    let n = 0;
    const entries = this.workspace.list();
    for (let i = 0; i < entries.length; i++) {
      const { doc } = entries[i];
      if (!doc.dirty) continue;
      if (!doc.file) { S.msg = `Buffer ${i + 1} has no file name`; return false; }
      try { fs.writeFileSync(doc.file, doc.lines.join('\n') + '\n'); doc.dirty = false; n++; }
      catch (e) { S.msg = 'Write failed: ' + e.message; return false; }
    }
    S.dirty = this.workspace.current().doc.dirty;
    S.msg = `${n} buffer(s) written`;
    return true;
  }

  clamp() {
    S.cy = Math.max(0, Math.min(S.lines.length - 1, S.cy));
    const max = S.mode === 'INSERT' ? this.cur().length : Math.max(0, this.cur().length - 1);
    S.cx = Math.max(0, Math.min(max, S.cx));
  }

  snap() {
    S.undo.push({ l: S.lines.slice(), cy: S.cy, cx: S.cx });
    if (S.undo.length > 300) S.undo.shift();
    S.redo = [];
    S.dirty = true;
  }

  restore(st) { S.lines = st.l; S.cy = st.cy; S.cx = st.cx; this.clamp(); S.want = S.cx; }

  undo(n) {
    for (let i = 0; i < n; i++) {
      const st = S.undo.pop();
      if (!st) { S.msg = 'Already at oldest change'; return; }
      S.redo.push({ l: S.lines.slice(), cy: S.cy, cx: S.cx });
      this.restore(st); S.dirty = true;
    }
  }

  redo(n) {
    for (let i = 0; i < n; i++) {
      const st = S.redo.pop();
      if (!st) { S.msg = 'Already at newest change'; return; }
      S.undo.push({ l: S.lines.slice(), cy: S.cy, cx: S.cx });
      this.restore(st); S.dirty = true;
    }
  }

  enterInsert() { S.mode = 'INSERT'; }

  load(f) {
    S.file = f;
    try {
      const t = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n').replace(/\t/g, '  ');
      S.lines = t.split('\n');
      if (S.lines.length > 1 && S.lines[S.lines.length - 1] === '') S.lines.pop();
      S.msg = `"${f}" ${S.lines.length}L`;
    } catch {
      S.lines = ['']; S.msg = `"${f}" [New]`;
    }
    S.cy = S.cx = S.want = S.top = S.left = 0;
    S.dirty = false; S.undo = []; S.redo = [];
  }

  save(f) {
    if (!f) { S.msg = 'No file name'; return false; }
    try {
      fs.writeFileSync(f, S.lines.join('\n') + '\n');
      S.file = f; S.dirty = false;
      S.msg = `"${f}" ${S.lines.length}L written`;
      return true;
    } catch (e) { S.msg = 'Write failed: ' + e.message; return false; }
  }

  motionCtx() { return { lines: S.lines, y: S.cy, x: S.cx, want: S.want, lastFind: S.lastFind }; }

  move(k, n, raw) {
    const m = Motions.resolve(k, n, raw, this.motionCtx());
    if (!m) return false;
    S.cy = m.y; S.cx = m.keep ? S.want : m.x;
    this.clamp();
    if (!m.keep) S.want = S.cx;
    return true;
  }

  doOp(op, r) {
    if (op.length === 2) { this.caseOp(op, r); return; }
    S.reg = { text: Ranges.extract(S.lines, r), lw: !!r.lw };
    if (op === 'y') {
      S.cy = r.y1; if (!r.lw) S.cx = r.x1;
      S.msg = S.reg.text.length > 2 ? `${S.reg.text.length} lines yanked` : '';
      this.clamp(); return;
    }
    this.snap();
    const L = S.lines;
    if (r.lw) {
      if (op === 'c') {
        L.splice(r.y1, r.y2 - r.y1 + 1, '');
        S.cy = r.y1; S.cx = 0;
      } else {
        L.splice(r.y1, r.y2 - r.y1 + 1);
        if (!L.length) L.push('');
        S.cy = Math.min(r.y1, L.length - 1); S.cx = this.firstNB();
      }
    } else {
      const tail = L[r.y2].slice(r.x2);
      L.splice(r.y1, r.y2 - r.y1 + 1, L[r.y1].slice(0, r.x1) + tail);
      S.cy = r.y1; S.cx = r.x1;
    }
    if (op === 'c') this.enterInsert();
    this.clamp(); S.want = S.cx;
  }

  paste(after) {
    const r = S.reg;
    if (!r.text.length) return;
    this.snap();
    const L = S.lines;
    if (r.lw) {
      const at = after ? S.cy + 1 : S.cy;
      L.splice(at, 0, ...r.text);
      S.cy = at; S.cx = this.firstNB();
    } else {
      const l = L[S.cy];
      const at = after && l.length ? S.cx + 1 : S.cx;
      const head = l.slice(0, at), tail = l.slice(at);
      if (r.text.length === 1) {
        L[S.cy] = head + r.text[0] + tail;
        S.cx = at + r.text[0].length - 1;
      } else {
        const t = r.text;
        L.splice(S.cy, 1, head + t[0], ...t.slice(1, -1), t[t.length - 1] + tail);
        S.cy++; S.cx = 0;
      }
    }
    this.clamp(); S.want = S.cx;
  }

  caseOp(op, r) {
    this.snap();
    const flip = (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase());
    const rot = (c) => { const b = c <= 'Z' ? 65 : 97; return String.fromCharCode(((c.charCodeAt(0) - b + 13) % 26) + b); };
    const f = op === 'gu' ? (t) => t.toLowerCase()
      : op === 'gU' ? (t) => t.toUpperCase()
        : op === 'g~' ? (t) => [...t].map(flip).join('')
          : (t) => t.replace(/[A-Za-z]/g, rot);
    const L = S.lines;
    for (let y = r.y1; y <= r.y2; y++) {
      const a = r.lw || y > r.y1 ? 0 : r.x1, b = r.lw || y < r.y2 ? L[y].length : r.x2;
      L[y] = L[y].slice(0, a) + f(L[y].slice(a, b)) + L[y].slice(b);
    }
    S.cy = r.y1;
    if (!r.lw) S.cx = r.x1;
    this.clamp(); S.want = S.cx;
  }

  searchWord(dir, whole) {
    const l = S.lines[S.cy], re = /\w+/g;
    let m, w = null;
    while ((m = re.exec(l))) if (m.index + m[0].length > S.cx) { w = m; break; }
    if (!w) { S.msg = 'No word under cursor'; return; }
    S.search = w[0]; S.sw = whole;
    S.cx = w.index;
    this.findNext(dir);
  }

  findNext(dir) {
    const p = S.search;
    if (!p) return;
    const L = S.lines, total = L.length;
    for (let i = 0; i <= total; i++) {
      const y = (((S.cy + dir * i) % total) + total) % total;
      const l = L[y];
      let x;
      if (dir > 0) x = Search.occurrence(l, p, i === 0 ? S.cx + 1 : 0, 1, S.sw);
      else x = i === 0 ? Search.occurrence(l, p, S.cx - 1, -1, S.sw) : Search.occurrence(l, p, l.length, -1, S.sw);
      if (x >= 0) { S.cy = y; S.cx = x; S.want = x; return; }
    }
    S.msg = 'Pattern not found: ' + p;
  }

  showErr(err) {
    T.open = true;
    for (const l of err.split(/\r?\n/)) T.lines.push(l);
    S.msg = err.split(/\r?\n/)[0].slice(0, 200);
  }

  filterRange(y1, y2, cmd) {
    if (!cmd) { S.msg = 'Usage: :[range]!command   (the lines arrive on stdin, or in $input for PowerShell)'; return; }
    S.msg = 'running...'; this.invalidate();
    const res = this.paneShell().filterSync(cmd, S.lines.slice(y1, y2 + 1).join('\n') + '\n');
    if (res.err) { this.showErr(res.err); return; }
    this.snap();
    S.lines = S.lines.slice(0, y1).concat(res.lines, S.lines.slice(y2 + 1));
    if (!S.lines.length) S.lines = [''];
    S.cy = Math.min(y1, S.lines.length - 1); S.cx = 0; S.want = 0; this.clamp();
    S.msg = `${y2 - y1 + 1} line(s) filtered, ${res.lines.length} line(s) returned`;
  }

  sendRange(y1, y2, cmd) {
    if (!cmd) { S.msg = 'Usage: :[range]w !command'; return; }
    S.msg = 'running...'; this.invalidate();
    const res = this.paneShell().filterSync(cmd, S.lines.slice(y1, y2 + 1).join('\n') + '\n');
    if (res.err) { this.showErr(res.err); return; }
    T.open = true; T.partial = false;
    T.lines.push(`${this.shortCwd()}$ w !${cmd}`);
    for (const l of res.lines) T.lines.push(l);
    S.msg = `${res.lines.length} line(s) of output in the pane`;
  }

  insertBelow(y, lines) {
    if (!lines.length) { S.msg = 'Nothing to insert'; return; }
    this.snap();
    S.lines = S.lines.slice(0, y + 1).concat(lines, S.lines.slice(y + 1));
    S.cy = y + 1; S.cx = this.firstNB(); this.clamp(); S.want = S.cx;
    S.msg = `${lines.length} line(s) inserted`;
  }

  readCmd(y, cmd) {
    if (!cmd) { S.msg = 'Usage: :r !command'; return; }
    S.msg = 'running...'; this.invalidate();
    const res = this.paneShell().filterSync(cmd, '');
    if (res.err) { this.showErr(res.err); return; }
    this.insertBelow(y, res.lines);
  }

  readFile(y, f) {
    if (!f) { S.msg = 'Usage: :r file'; return; }
    try { this.insertBelow(y, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n').replace(/\t/g, '  ').replace(/\n$/, '').split('\n')); }
    catch (e) { S.msg = 'Cannot read ' + f; }
  }

  isShell() {
    const f = S.file || '';
    if (/\.(sh|bash|zsh|ksh|bats)$/i.test(f) || /(^|[\\/])(\.bashrc|\.bash_profile|\.bash_aliases|\.profile|\.zshrc|PKGBUILD)$/.test(f)) return true;
    return /^#!.*\b(ba|z|k|da|a)?sh\b/.test(S.lines[0] || '');
  }

  fileKind() {
    const f = S.file || '';
    if (/\.(ps1|psm1|psd1)$/i.test(f) || /^#!.*\bpwsh\b/.test(S.lines[0] || '')) return 'pwsh';
    return this.isShell() ? 'bash' : '';
  }

  paneShell() {
    if (!T.shell) {
      const order = IS_WIN ? [T.pwshBackend, T.bashBackend] : [T.bashBackend, T.pwshBackend];
      T.setShell((order.find((backend) => backend.available()) || order[0]).name);
    }
    return T.backend;
  }

  menv() {
    return { ...process.env, MINIVIM_FILE: S.file ? path.resolve(S.file) : '', MINIVIM_LINE: String(S.cy + 1), MINIVIM_COL: String(S.cx + 1) };
  }

  runFile(args, mode) {
    if (!S.file) { S.msg = 'No file name (use :w name.ps1 or name.sh first)'; return; }
    if (T.busy) { S.msg = 'A process is still running (focus the pane, Ctrl-C)'; return; }
    const kind = this.fileKind();
    const backend = kind ? T.backendFor(kind) : this.paneShell();
    if (!backend.available()) { S.msg = (backend.name === 'bash' ? 'bash' : 'PowerShell (pwsh or powershell)') + ' not found on PATH'; return; }
    if (S.dirty && !this.save(S.file)) return;
    const spec = {
      abs: path.resolve(S.file), args, shebangLine: S.lines[0] || '', env: this.menv(), cwd: T.cwd, mode,
    };
    T.open = true; T.partial = false;
    T.lines.push(`${this.shortCwd()}$ ${backend.scriptLabel(mode)} ${S.file}${args && mode !== 'check' ? ' ' + args : ''}`);
    T.runStart = T.lines.length;
    T.errors.clear();
    const started = backend.runScript(T, spec, mode);
    if (backend.name === 'bash' && mode === 'env' && started) S.msg = 'DRY_RUN=1 is set - the script must honor it, otherwise it runs for real';
    if (mode === 'confirm') T.focus = true;   // answers to the prompts are typed in the pane
  }

  dryRun(arg) {
    const backend = T.backendFor(this.fileKind() || this.paneShell().name);
    const run = backend.dryRun(arg);
    this.runFile(run.args, run.mode);
  }

  errJump(d) {
    const e = T.errors.next(d);
    if (!e) { S.msg = 'No error locations'; return; }
    if (!sameFile(e.file, S.file)) {
      if (!fs.existsSync(e.file)) { S.msg = 'Cannot open ' + e.file; return; }
      this.openFile(e.file);
    }
    S.cy = Math.min(e.y, S.lines.length - 1); S.cx = e.x;
    this.clamp(); S.want = S.cx;
    S.msg = `error ${T.errors.index + 1}/${T.errors.errs.length}`;
  }

  main() {
    if (!inp.isTTY) { console.error('minivim needs an interactive terminal'); process.exit(1); }
    const args = process.argv.slice(2);
    const sh = args.find((a) => /^--shell=(bash|pwsh)$/.test(a));
    if (sh) T.setShell(sh.slice(8));
    const files = args.filter((a) => !a.startsWith('--'));
    if (files.length) { this.load(files[0]); if (!T.shell) T.setShell(this.fileKind()); for (const f of files.slice(1)) this.openFile(f); this.bufGo(0); }
    this.startupHint.start();
    out.write('\x1b[?1049h');
    inp.setRawMode(true);
    if (!inp.isRaw) { cleanup(); console.error('minivim could not switch the terminal to raw mode (Ctrl-Q needs it)'); process.exit(1); }
    inp.setEncoding('utf8');
    inp.resume();
    inp.on('data', (d) => {
      for (const k of KeyParser.parse(d)) {
        try { this.dispatch(k); } catch (e) { S.msg = 'Error: ' + e.message; }
        this.invalidate();
      }
    });
    out.on('resize', () => this.invalidate());
    process.on('exit', cleanup);
    process.on('uncaughtException', (e) => { cleanup(); console.error(e); process.exit(1); });
    this.invalidate();
  }

  handleKey(k) {
    if (!(k === 'C-q' && !(T.focus && T.open))) this.quitGuard.disarm();
    if (S.mode !== 'COMMAND' && S.mode !== 'SEARCH') S.msg = '';
    if (k === 'F2') { this.hud.toggle(); return; }
    if (S.hud && !(T.focus && T.open)) this.hud.record(k);   // pane keystrokes are never recorded
    if (k === 'F5' || k === 'F6') { if (S.mode === 'INSERT') { S.mode = 'NORMAL'; this.clamp(); } if (k === 'F6') this.dryRun(''); else this.runFile(''); return; }
    if (k === 'C-w') { if (T.open) T.focus = !T.focus; else S.msg = 'No terminal open (:term)'; return; }
    if (T.focus && T.open) return T.handleKey(k);
    if (k === 'C-q') { this.quitGuard.ctrlQ(); return; }
    if (k === 'C-s') { this.save(S.file); return; }
    const mode = S.mode;
    const result = this.modes.get(mode).handle(this, k);
    if (mode === 'VISUAL' && S.mode === 'VISUAL') S.lastVis = { a: { ...S.anchor }, c: { y: S.cy, x: S.cx }, vl: S.vline };   // for gv
    return result;
  }

  dispatch(k) {
    this.handleKey(k);
    this.invalidate();
  }

  invalidate() {
    if (this.pendingRender) return;
    this.pendingRender = true;
    setImmediate(() => {
      this.pendingRender = false;
      this.renderer.draw(this);
    });
  }
}

editor = new Editor(S, new Workspace(), out);
T = editor.pane;

function cleanup() {
  if (editor.cleaned) return;
  editor.cleaned = true;
  try { if (T.proc) T.interrupt(); } catch {}
  T.dispose();
  try { out.write('\x1b[0m\x1b[?25h\x1b[?1049l'); } catch {}
  try { inp.setRawMode(false); } catch {}
}

function start() {
  return editor.main();
}

start();
