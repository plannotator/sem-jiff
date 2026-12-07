// Inlined-function detection, producing `inlinedFunction` operations.
//
// A helper H is inlined into a caller C when:
//   1. H exists in the old file and is gone from the new one,
//   2. old C calls H and new C no longer does,
//   3. H's statements (minus its final return) reappear inside new C, and
//   4. H's return value replaces the call expression.
// Extraction is the same check with the two versions swapped (see extract.ts).
import type { Node } from 'web-tree-sitter';
import { isComment, type LanguageConfig } from './parse.ts';
import { likelyMoved, probabilityMoved, type Evidence } from './classifier.ts';
import { currentSetup, flags, rule, trial, type Candidate } from './runtime.ts';
import { pairFunctions } from './pairing.ts';
import type { SemanticDiffLineRange, SemanticDiffOperation } from './pierre-types.ts';
import type { DecidedBy } from './symbol-types.ts';
import {
  allStatements,
  callsTo,
  dice,
  endLine,
  functionsIn,
  nodesWithTokens,
  pos,
  range,
  rangeOf,
  startLine,
  tokens,
  type FunctionInfo,
} from './syntax.ts';

export interface InlineOptions {
  /** Minimum token similarity for a helper statement to count as moved. */
  statementSimilarity: number;
  /** Minimum share of the helper's tokens that must reappear in the caller. */
  coverage: number;
  /** Set by extract detection, which runs this check with the versions swapped. */
  mirrored?: boolean;
  /**
   * Let the learned check (`classifier.ts`) accept candidates the rules reject. Off by default:
   * it added finds on practice projects it had not seen, but none on the held-out sets.
   */
  learned?: boolean;
  /** Per-diff second opinion (takes precedence over `configure({ secondOpinion })`). */
  secondOpinion?: (candidate: Candidate) => boolean;
}

export const DEFAULT_INLINE_OPTIONS: InlineOptions = { statementSimilarity: 0.7, coverage: 0.5 };

const key = (n: Node) => tokens(n).join('\u0000');

/** Names and literals: what a statement is about, without its punctuation and keywords. */
const KEYWORDS = new Set(['if', 'else', 'return', 'throw', 'new', 'const', 'let', 'var', 'await', 'async', 'for', 'while', 'nil', 'null', 'undefined', 'true', 'false', 'err', 'error', 'self', 'this', 'fn', 'func', 'def', 'let', 'mut', 'Ok', 'Err', 'Some', 'None']);
// String literals count three times: in error checks and guard clauses
// (`return fmt.Errorf("open db: %w", err)`) the message is what tells them apart.
function words(n: Node): string[] {
  const out: string[] = [];
  const walk = (x: Node) => {
    if (isComment(x)) return;
    if (/string|template/.test(x.type) && !/content|fragment/.test(x.type)) {
      out.push(x.text, x.text, x.text); // the whole literal: grammars split it into quotes and content
      return;
    }
    if (x.childCount === 0) {
      if (/^[\p{L}\p{N}_$]/u.test(x.text) && !KEYWORDS.has(x.text)) out.push(x.text);
      return;
    }
    for (const c of x.children) if (c) walk(c);
  };
  walk(n);
  return out;
}

/**
 * The statement's shape with string contents masked: error checks and guard clauses
 * (`if err != nil { return fmt.Errorf("...", err) }`, `if (!x) throw new Error('...')`)
 * repeat across a file and cannot show that code moved.
 */
// Text-based and only for short statements: boilerplate is short, and taking every
// nested statement's tokens costs time in proportion to depth.
const shape = (n: Node) =>
  n.endIndex - n.startIndex > 300 ? null : n.text.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, '"').replace(/\s+/g, '');
function boilerplate(roots: Node[], cfg: LanguageConfig): Set<string> {
  // Repeated within one version: a moved statement has one copy in each, which is not repetition.
  const out = new Set<string>();
  for (const r of roots) {
    const seen = new Map<string, number>();
    for (const st of allStatements(r, cfg)) {
      const k = shape(st);
      if (k !== null) seen.set(k, (seen.get(k) ?? 0) + 1);
    }
    for (const [k, n] of seen) if (n >= 2) out.add(k);
  }
  return out;
}
/** Statements of a tree by shape (short ones only, as in boilerplate). */
function statementsByShape(root: Node, cfg: LanguageConfig): Map<string, Node[]> {
  const out = new Map<string, Node[]>();
  for (const st of allStatements(root, cfg)) {
    const k = shape(st);
    if (k !== null) out.set(k, [...(out.get(k) ?? []), st]);
  }
  return out;
}

const inside = (n: Node, outer: Node) => outer.startIndex <= n.startIndex && n.endIndex <= outer.endIndex;

/**
 * Trial RUBY_SHAPES: a helper pulled out of several callers left one copy of each of its statements per caller, which
 * reads as repetition. Such a statement is evidence after all for this helper when, on the helper's side, every
 * copy is inside the helper, and on the other side every copy is inside a caller of it.
 */
function repeatedFor(
  helper: FunctionInfo,
  fns: FunctionInfo[],
  counterpart: (f: FunctionInfo) => FunctionInfo | null | undefined,
  common: Set<string>,
  [here, there]: readonly [Map<string, Node[]>, Map<string, Node[]>],
  cfg: LanguageConfig
): Set<string> {
  const callers = fns.flatMap((f) => {
    const other = f !== helper ? counterpart(f) : null;
    return other && callsTo(f.node, helper.name, cfg, helper.node).some((c) => !inside(c, helper.node)) ? [other.node] : [];
  });
  if (!callers.length) return common;
  const out = new Set(common);
  for (const st of allStatements(helper.body, cfg)) {
    const k = shape(st);
    if (k === null || !common.has(k)) continue;
    const mine = here.get(k) ?? [];
    const theirs = there.get(k) ?? [];
    if (mine.every((n) => inside(n, helper.node)) && theirs.length >= 2 && theirs.every((n) => callers.some((c) => inside(n, c)))) out.delete(k);
  }
  return out;
}

/** Leaf tokens with their offsets, as tokens() reads them. */
function leaves(n: Node): Array<{ text: string; start: number; end: number }> {
  const out: Array<{ text: string; start: number; end: number }> = [];
  const stack: Node[] = [n];
  while (stack.length) {
    const x = stack.pop()!;
    if (isComment(x)) continue;
    if (x.childCount === 0) { if (x.text.length) out.push({ text: x.text, start: x.startIndex, end: x.endIndex }); continue; }
    for (let i = x.childCount - 1; i >= 0; i--) { const c = x.child(i); if (c) stack.push(c); }
  }
  return out;
}

/**
 * Trial RUBY_SHAPES: the call replaced one expression of a statement and nothing else in it changed (`params:
 * env[Q].merge(env[F] || Hash[])` became `params: extract_params(env)`). That place anchors the old expression,
 * so it is the helper's value when it is similar enough (half its tokens, the same calls, no other literals).
 */
function inPlace(call: Node, value: Node, body: Node, fresh: Node[], cfg: LanguageConfig): Node | null {
  let st: Node = call;
  while (st.parent && st.parent.id !== body.id && !(cfg.blockTypes.has(st.parent.type) && cfg.statementsOf(st.parent).some((x) => x.id === st.id))) st = st.parent;
  if (st.id === call.id) return null;
  const ls = leaves(st);
  const before = ls.filter((l) => l.end <= call.startIndex).map((l) => l.text);
  const after = ls.filter((l) => l.start >= call.endIndex).map((l) => l.text);
  if (before.length + after.length < 2) return null;
  const want = tokens(value);
  if (want.length < 3) return null;
  const wantCalls = methodsCalled(value);
  for (const f of outermost(fresh)) {
    const lf = leaves(f);
    const n = lf.length - before.length - after.length;
    if (n < 3 || lf.slice(0, before.length).some((l, i) => l.text !== before[i]) || lf.slice(lf.length - after.length).some((l, i) => l.text !== after[i])) continue;
    const mid = lf.slice(before.length, before.length + n);
    if (dice(mid.map((l) => l.text), want) < 0.5) continue;
    const node = f.descendantForIndex(mid[0]!.start, mid.at(-1)!.end);
    if (!node || disjointLiterals(literals(node), literals(value))) continue;
    const calls = methodsCalled(node);
    if (wantCalls.size && ![...calls].some((x) => wantCalls.has(x))) continue;
    return node;
  }
  return null;
}

/** Ruby: the names of the methods a node calls (`a.b.c(d)` calls b and c). */
function methodsCalled(n: Node): Set<string> {
  const out = new Set<string>();
  const stack: Node[] = [n];
  while (stack.length) {
    const x = stack.pop()!;
    if (x.type === 'call') { const m = x.childForFieldName('method')?.text; if (m) out.add(m); }
    for (const c of x.namedChildren) if (c) stack.push(c);
  }
  return out;
}

/** Ruby: the call is a statement of its own (also as the body of a modifier `if`), so its value is not used. */
function valueDropped(call: Node, cfg: LanguageConfig): boolean {
  let x = call;
  while (x.parent && /^(if|unless|while|until)_modifier$/.test(x.parent.type) && x.parent.childForFieldName('body')?.id === x.id) x = x.parent;
  const block = x.parent;
  return !!block && cfg.blockTypes.has(block.type) && cfg.statementsOf(block).some((s) => s.id === x.id);
}

const why = (helper: string, reason: string) => { if (flags.reasons()) console.error(`[inline] ${helper}: ${reason}`); };

/** `const x = helper(...)` where the helper returns the identifier `x`. */
function assignsToSameName(call: Node, value: Node): boolean {
  if (value.namedChildCount !== 0) return false;
  for (let n = call.parent; n; n = n.parent) {
    const name = n.childForFieldName('name') ?? n.childForFieldName('left');
    if (name) return name.text === value.text;
    if (n.type.endsWith('statement') || n.type.endsWith('declaration')) return false;
  }
  return false;
}

/** The literal text in a node: string pieces around any code inside, and symbols (`"msg"`, `:no_session`). */
function literals(n: Node): Set<string> {
  const out = new Set<string>();
  const walk = (x: Node) => {
    if (isComment(x)) return;
    if ((/string|template/.test(x.type) && !/content|fragment/.test(x.type)) || /^(simple_symbol|delimited_symbol|hash_key_symbol|symbol_literal)$/.test(x.type)) {
      // The code inside a string (`"${a.line}:"`) is not literal: only the text around it counts.
      let text = x.text;
      for (const c of [...x.namedChildren].reverse()) if (c && /interpolation|substitution|template_|expression/.test(c.type)) text = text.slice(0, c.startIndex - x.startIndex) + '\u0000' + text.slice(c.endIndex - x.startIndex);
      // Pieces with a letter or digit: quotes and separators say nothing.
      for (const piece of text.split('\u0000')) if (/[\p{L}\p{N}]/u.test(piece)) out.add(piece);
      return;
    }
    for (const c of x.namedChildren) if (c) walk(c);
  };
  walk(n);
  return out;
}

/** Both have literals and share none. */
const disjointLiterals = (a: Set<string>, b: Set<string>) => a.size > 0 && b.size > 0 && ![...a].some((x) => b.has(x));

/** Best one-to-one pairing of two statement lists by similarity, greedy and deterministic. */
/** Statements this long (in tokens) rarely look alike by chance. */
const LONG_STATEMENT = 25;

function pairStatements(a: Node[], b: Node[], min: number, common: Set<string> = new Set()): Array<{ a: Node; b: Node; similarity: number }> {
  const ta = a.map(tokens);
  const tb = b.map(tokens);
  // Trial XI_EVIDENCE: lookalikes that differ only in their literals are different code
  // (`emit(offset, "Missing comma")` is not `emit(offset, "Unnecessary comma")`, `fetch :error` is not `fetch :no_session`).
  const literalAware = trial('XI_EVIDENCE');
  const la = literalAware ? a.map(literals) : [];
  const lb = literalAware ? b.map(literals) : [];
  const wa = a.map(words);
  const wb = b.map(words);
  const ca = ta.map((t) => new Set(calledNames(t)));
  const cb = tb.map((t) => new Set(calledNames(t)));
  // Code that calls something else does something else: `card.classList.add('hidden')`
  // is not `search.classList.toggle('hidden', !visible)`, however alike their words.
  const sameAction = (i: number, j: number) => !ca[i]!.size || !cb[j]!.size || [...ca[i]!].some((c) => cb[j]!.has(c));
  const candidates: Array<[number, number, number]> = [];
  ta.forEach((x, i) => {
    const k = shape(a[i]!);
    if (k !== null && common.has(k)) return;
    tb.forEach((y, j) => {
      const s = dice(x, y);
      // Same punctuation and keywords is not enough: `db, err := openDB(cfg.DSN)` is
      // not `exp, err := newExporter(cfg.TraceURL)`. In a short statement, where shapes repeat
      // by chance, most names and values must match too (60%); a long one is evidence by its length.
      if (s >= min && sameAction(i, j) && (x.length >= LONG_STATEMENT || !wa[i]!.length || dice(wa[i]!, wb[j]!) >= 0.6) && (!literalAware || !disjointLiterals(la[i]!, lb[j]!))) candidates.push([s, i, j]);
    });
  });
  candidates.sort((p, q) => q[0] - p[0] || p[1] - q[1] || p[2] - q[2]);
  const usedA = new Set<number>();
  const usedB = new Set<number>();
  const out: Array<{ a: Node; b: Node; similarity: number }> = [];
  for (const [s, i, j] of candidates) {
    if (usedA.has(i) || usedB.has(j)) continue;
    usedA.add(i);
    usedB.add(j);
    out.push({ a: a[i]!, b: b[j]!, similarity: s });
  }
  return out.sort((p, q) => p.a.startIndex - q.a.startIndex);
}

/**
 * Where the helper's return value landed in the caller: an exact copy if there
 * is one, else the most similar fresh expression (the value may have been
 * edited along the way, e.g. wrapped in another call).
 */
function findReplacementAnywhere(
  body: Node,
  value: Node,
  after: number,
  inFresh: (n: Node) => boolean,
  minSimilarity: number,
  check: 'none' | 'keepNames' | 'sameCalls' = 'none',
  passedIn: Node | null = null,
  params: ReadonlySet<string> | null = null,
  substitution: { tokens: string[]; own: boolean[] } | null = null,
  grown: Node | null = null,
  other: Node | null = null
): Node | null {
  const exact = nodesWithTokens(body, tokens(value)).find((n) => n.startIndex >= after && inFresh(n));
  if (exact) return exact;
  const substituted = substitution?.tokens ?? null;
  const substitutedOwn = substitution?.own ?? null;
  // The value with the call's arguments in place of the parameters, found exactly:
  // `usesRegisterHooks(process.versions.node)` replaced `Number(process.versions.node.split('.')[0]) >= 26`.
  if (substituted && substituted.length >= SUBSTITUTED_MIN_TOKENS) {
    const hit = nodesWithTokens(body, substituted).find((n) => n.startIndex >= after && inFresh(n));
    if (hit) return hit;
  }
  // A value that grew around the old expression: the code the caller lost reads, in order,
  // inside the (substituted) value (`paths.sort().join(",")` became a helper that also
  // encodes commas). Only for a helper that is a single expression, and only a substantial
  // piece that calls something and is gone from the caller's other version (`grown`): one
  // still there was kept, perhaps edited, not moved.
  if (grown) {
    const full = substituted ?? tokens(value);
    const own = substitutedOwn ?? full.map(() => true);
    let hit: Node | null = null;
    const walk = (n: Node) => {
      if (hit) return;
      if (n.startIndex >= after && inFresh(n) && n.namedChildCount > 0) {
        const t = tokens(n);
        if (t.length >= GROWN_MIN_TOKENS && t.length < full.length && new Set(calledNames(t)).size >= 2 && distinctNames(t) >= 2 && ownInOrder(t, full, own) >= Math.max(4, t.length / 2) && !nodesWithTokens(grown, t).length) { hit = n; return; }
      }
      for (const c of n.namedChildren) if (c) walk(c);
    };
    walk(body);
    if (hit) return hit;
  }
  const want = tokens(value);
  // Trial XI_EVIDENCE: a Ruby symbol names what it fetches or sends (`fetch :no_session` is not `fetch :error`): kept too.
  const names = check === 'keepNames' ? want.filter((t) => /^[A-Za-z_$][\w$]*$/.test(t) || (trial('XI_EVIDENCE') && /^:[A-Za-z_]\w*[?!=]?$/.test(t))) : [];
  // Calls in the arguments at the call site stand in for the helper's parameters.
  const wantCalls = new Set([...calledNames(want), ...(passedIn ? calledNames(tokens(passedIn)) : [])]);
  // The older code may not call anything the newer value does not (`Config.FileNames()` is not `Config.BaseDirectory()`).
  // With nothing else to go on, the candidate must also make the value's own calls:
  // `requireNonNull(in)` is not the bare `(in)` it was matched against.
  const valueCalls = check === 'none' ? [] : calledNames(want);
  const callsOk = (t: string[]) =>
    (check !== 'sameCalls' || calledNames(t).every((c) => wantCalls.has(c))) && valueCalls.every((c) => calledNames(t).includes(c));
  let best: Node | null = null;
  let bestScore = minSimilarity;
  const wantLiterals = trial('XI_EVIDENCE') ? literals(value) : null;
  const walk = (n: Node) => {
    if (n.startIndex >= after && inFresh(n) && n.namedChildCount > 0) {
      const t = tokens(n);
      if (t.length >= want.length / 2 && t.length <= want.length * 2) {
        const s = dice(want, t);
        if (s > bestScore && names.every((x) => t.includes(x)) && callsOk(t) && (params === null || sameOrder(want, t, params, VALUE_ORDER)) && !(wantLiterals && disjointLiterals(wantLiterals, literals(n)))) {
          bestScore = s;
          best = n;
        }
      }
    }
    for (const c of n.namedChildren) if (c) walk(c);
  };
  walk(body);
  return best;
}

/**
 * Where the helper's return value landed, unless the caller's other version holds that
 * expression word for word as often as this one: then it was there all along and did not
 * come from the helper (a new `runValuesUncached` beside an unchanged `runValues`).
 */
function findReplacement(...args: Parameters<typeof findReplacementAnywhere>): Node | null {
  const found = findReplacementAnywhere(...args);
  const [body, , , , , , , , , , other] = args;
  if (!found || !other) return found;
  const t = tokens(found);
  return occurrences(other, t) >= occurrences(body, t) ? null : found;
}

/**
 * A one-line arrow helper has only its value to go on, so it must read the same: tokens in the same order (`a > b`
 * is not `b > a`), and every name it uses besides the helper's own parameters present
 * (`d.ownerId === u.id` is not `d.authorId === u.id`). A parameter matches any name.
 */
function sameOrder(want: string[], t: string[], params: ReadonlySet<string>, min: number): boolean {
  const ident = (x: string) => /^[#\p{L}_$][\p{L}\p{N}_$]*$/u.test(x);
  if (!want.every((x) => !ident(x) || params.has(x) || KEYWORDS.has(x) || t.includes(x))) return false;
  const eq = (a: string, b: string) => a === b || (params.has(a) && ident(b));
  let prev = new Array<number>(t.length + 1).fill(0);
  for (let i = 1; i <= want.length; i++) {
    const cur = new Array<number>(t.length + 1).fill(0);
    for (let j = 1; j <= t.length; j++) cur[j] = eq(want[i - 1]!, t[j - 1]!) ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    prev = cur;
  }
  return (2 * prev[t.length]!) / (want.length + t.length) >= min;
}

/** The old expression a grown value must contain, at least. */
const GROWN_MIN_TOKENS = 8;

/**
 * How many of `t`'s tokens come from the helper's own code (not the arguments put in its
 * place), when `t` reads in order inside `full`; 0 when it does not. An argument alone
 * turning up is no evidence: it was passed in either way.
 */
function ownInOrder(t: string[], full: string[], own: boolean[]): number {
  let j = 0;
  let mine = 0;
  full.forEach((x, i) => {
    if (j < t.length && x === t[j]) {
      if (own[i]) mine++;
      j++;
    }
  });
  return j === t.length ? mine : 0;
}

function distinctNames(t: string[]): number {
  return new Set(t.filter((x) => /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(x) && !KEYWORDS.has(x))).size;
}

/** A substituted value this short could turn up by chance. */
const SUBSTITUTED_MIN_TOKENS = 6;

/**
 * The helper's return value with each parameter replaced by the argument passed for it
 * at the call. Null when the call passes nothing that differs or the lists cannot be lined up.
 */
function substitutedValue(helper: FunctionInfo, value: Node, call: Node): { tokens: string[]; own: boolean[] } | null {
  const v = helper.node.childForFieldName('value');
  const list = helper.node.childForFieldName('parameters') ?? v?.childForFieldName('parameters') ?? v?.childForFieldName('parameter');
  const args = call.childForFieldName('arguments');
  if (!list || !args) return null;
  const nameOf = (p: Node): string | null => {
    const n = p.type === 'identifier' ? p : p.childForFieldName('pattern') ?? p.childForFieldName('name');
    return n && n.type === 'identifier' ? n.text : null;
  };
  const ps = list.type === 'identifier' ? [list] : list.namedChildren.filter((c): c is Node => !!c && !isComment(c));
  const as = args.namedChildren.filter((c): c is Node => !!c && !isComment(c));
  const map = new Map<string, string[]>();
  ps.forEach((p, i) => {
    const name = nameOf(p);
    if (name && as[i] && as[i]!.text !== name) map.set(name, tokens(as[i]!));
  });
  if (!map.size) return null;
  const out: string[] = [];
  const own: boolean[] = [];
  tokens(value).forEach((t, i, all) => {
    const arg = map.has(t) && all[i - 1] !== '.' ? map.get(t)! : null;
    for (const x of arg ?? [t]) { out.push(x); own.push(!arg); }
  });
  return { tokens: out, own };
}

/** How closely, in order, a value alone must match (a real one is copied nearly as is). */
const VALUE_ORDER = 0.9;

/** The names a function takes as parameters. */
function parameterNames(f: FunctionInfo): Set<string> {
  const v = f.node.childForFieldName('value');
  const list = f.node.childForFieldName('parameters') ?? v?.childForFieldName('parameters') ?? v?.childForFieldName('parameter');
  return new Set(list ? tokens(list).filter((x) => /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(x)) : []);
}

/** Names directly followed by `(`: the functions an expression calls. */
function calledNames(t: string[]): string[] {
  return t.filter((x, i) => t[i + 1] === '(' && /^[A-Za-z_$][\w$]*$/.test(x));
}

/** The helper's container: its header through the opening brace (and that line's break), and its closing brace. */
function containerRanges(helper: FunctionInfo, lines: string[]) {
  // A one-line arrow has no braces: its container is everything before the expression.
  if (helper.body.parent?.type === 'arrow_function' && helper.body.type !== 'statement_block') {
    return [range(pos(helper.node.startPosition), pos(helper.body.startPosition))];
  }
  const open = helper.body.child(0);
  const close = helper.body.child(helper.body.childCount - 1);
  if (!open || !close) throw new Error('function body without braces');
  const header = range(pos(helper.node.startPosition), pos(open.endPosition));
  const openLine = lines[open.endPosition.row] ?? '';
  // Nothing after the brace on its line: include the line break, as in the reference fixture (test/fixtures/pierre-inlined-function-go.json).
  if (openLine.slice(open.endPosition.column).trim() === '') header.end.character = openLine.length + 1;
  return [header, rangeOf(close)];
}

/** First line of the blank run directly above `line` (1-based), so a removed helper takes its separator with it. */
function withLeadingBlankLines(line: number, lines: string[]): number {
  let l = line;
  while (l > 1 && (lines[l - 2] ?? '').trim() === '') l--;
  return l;
}

// The "callers still call it" check counts only calls that could reach this helper (argument counts).

export function detectInlined(
  oldRoot: Node,
  newRoot: Node,
  oldText: string,
  cfg: LanguageConfig,
  options: InlineOptions = DEFAULT_INLINE_OPTIONS
): SemanticDiffOperation[] {
  const oldFns = functionsIn(oldRoot, cfg);
  const newFns = functionsIn(newRoot, cfg);
  const { counterpart, hasTwin } = pairFunctions(oldFns, newFns, oldRoot, newRoot, cfg);
  const oldLines = oldText.split('\n');
  const ops: SemanticDiffOperation[] = [];
  const common = boilerplate([oldRoot, newRoot], cfg);
  // Trial XI_EVIDENCE: every candidate is scored first, then assigned one to one (see assignEvidence).
  const oneToOne = trial('XI_EVIDENCE');
  const accepted: Accepted[] = [];
  // Trial RUBY_SHAPES (Ruby): see repeatedFor and tailIsValue.
  const rubyShapes = trial('RUBY_SHAPES') && cfg.id === 'ruby';
  const copies = rubyShapes ? [statementsByShape(oldRoot, cfg), statementsByShape(newRoot, cfg)] as const : null;

  for (const helper of oldFns.filter((f) => {
    if (counterpart(f)) { why(f.name, 'not a candidate: it still exists on the other side'); return false; }
    if (hasTwin(f)) { why(f.name, 'its body reappears in another function (moved or renamed)'); return false; }
    return true;
  })) {
    // Debug only: why a helper never became a candidate with any caller.
    const seen = flags.reasons() ? { calledByUnpaired: 0, stillCalled: 0, candidates: 0 } : null;
    const helperCommon = copies ? repeatedFor(helper, oldFns, counterpart, common, copies, cfg) : common;
    for (const caller of oldFns) {
      if (caller === helper) continue;
      const callerNew = counterpart(caller);
      if (!callerNew) {
        if (seen && callsTo(caller.node, helper.name, cfg, helper.node).some((c) => !(helper.node.startIndex <= c.startIndex && c.endIndex <= helper.node.endIndex))) seen.calledByUnpaired++;
        continue;
      }
      // A call inside the helper itself is recursion or a shadowing outer name, not a call site.
      const calls = callsTo(caller.node, helper.name, cfg, helper.node).filter((c) => !(helper.node.startIndex <= c.startIndex && c.endIndex <= helper.node.endIndex));
      if (!calls.length) continue;
      if (callsTo(callerNew.node, helper.name, cfg, rule('STILL_CALLED_ARITY') ? helper.node : undefined).length) { if (seen) seen.stillCalled++; continue; }
      if (seen) seen.candidates++;
      // Trial XI_EVIDENCE: code inside a parse error is no evidence of anything.
      if (oneToOne && [helper, caller, callerNew].some((f) => unreadable(f.node))) { why(helper.name, 'not a candidate: its helper or caller sits inside a parse error'); continue; }

      let c = makeCase({ helper, caller, callerNew, calls, oldFns, newFns, cfg, common: helperCommon, options });
      // Evidence 1: the helper's statements reappear one by one. Evidence 2, when statements changed
      // shape on the way (`x = A` in an if/else chain became `return A`): the helper's tokens line up,
      // in order, with the code the caller lost.
      let found = byStatements(c) ?? alignedTokens(c.stmts, c.fresh, helper.name, callerNew.body, caller.body, helper.node);
      // Trial RUBY_SHAPES: the tail read as a statement did not pair; read it as the value, as by default.
      if (!found && c.tailDropped) {
        why(helper.name, 'tail as a statement found nothing: read as the value');
        c = makeCase({ helper, caller, callerNew, calls, oldFns, newFns, cfg, common: helperCommon, options, tailAsValue: true });
        found = byStatements(c) ?? alignedTokens(c.stmts, c.fresh, helper.name, callerNew.body, caller.body, helper.node);
      }
      // The rules above are strict on purpose. A candidate they reject can still be accepted by the
      // learned check (`classifier.ts`) or a second opinion (a decision model), each with its own guards.
      const secondOpinion = options.secondOpinion ?? currentSetup().secondOpinion;
      const learned = options.learned || flags.learned();
      const needEvidence = (!found && (learned || !!secondOpinion)) || flags.features();
      const ev = needEvidence ? evidence(c) : null;
      if (flags.features()) console.error('[feat] ' + JSON.stringify({ kind: options.mirrored ? 'extract' : 'inline', helper: helper.name, caller: caller.name, accepted: !!found, ...ev!.numbers, code: { helper: helper.node.text, caller: caller.node.text, callerNew: callerNew.node.text } }));
      if (!found && ev && learned) found = byLearnedCheck(c, ev);
      if (!found && ev && secondOpinion) found = bySecondOpinion(c, ev, secondOpinion);
      if (!found) continue;
      const { pairs, replacement } = found;
      const by = found.by ?? 'rules';
      if (oneToOne) accepted.push({ c, pairs, replacement, by, order: accepted.length });
      else ops.push(buildOperation({ helper, calls, ret: c.ret, pairs, replacement, by, oldLines }));
    }
    if (seen && !seen.candidates)
      why(helper.name, seen.stillCalled ? 'not a candidate: callers still call it' : seen.calledByUnpaired ? "not a candidate: its callers have no counterpart on the other side" : 'not a candidate: no call to it found');
  }
  if (oneToOne) for (const a of assignEvidence(accepted)) ops.push(buildOperation({ helper: a.c.helper, calls: a.c.calls, ret: a.c.ret, pairs: a.pairs, replacement: a.replacement, by: a.by, oldLines }));
  return ops;
}

/**
 * The function sits inside a parse error: the parser lost the code around it (a class header it could not read
 * turns the members into top-level functions). An error inside a function (newer syntax the grammar lacks) is
 * not enough: the function is still where it was.
 */
function unreadable(n: Node): boolean {
  for (let p = n.parent; p; p = p.parent) if (p.isError) return true;
  return false;
}

type Accepted = { c: Case; pairs: Pair[]; replacement: Node | null; by: DecidedBy; order: number };

/**
 * Trial XI_EVIDENCE: one piece of evidence backs one operation. A statement of the caller's other version, the
 * expression that replaced a call, and a call site belong to the candidate that explains the most of its helper
 * (helper tokens matched, weighted by similarity; then the share of its helper); a helper may still go to several callers. A candidate that
 * shares a call site loses; one that shares moved code keeps what is left only if that still covers enough of its
 * helper. Candidates are not handed leftover lines: a loser is rebuilt from its own evidence or dropped.
 */
function assignEvidence(cands: Accepted[]): Accepted[] {
  const helperTokens = (c: Case) => c.stmts.reduce((n, s) => n + tokens(s).length, 0) || 1;
  const valueTokens = (a: Accepted) => (a.replacement ? tokens(a.replacement).length : 0);
  const score = (a: Accepted, pairs: Pair[]) => pairs.reduce((n, p) => n + tokens(p.a).length * p.similarity, 0) + valueTokens(a);
  // The same node, not merely nested: two helpers can come out of one large statement.
  const overlaps = (x: Node, y: Node) => x.startIndex === y.startIndex && x.endIndex === y.endIndex;
  const order = [...cands].sort((x, y) => score(y, y.pairs) - score(x, x.pairs) || score(y, y.pairs) / helperTokens(y.c) - score(x, x.pairs) / helperTokens(x.c) || x.order - y.order);
  const usedBodies: Node[] = [];
  const usedCalls = new Set<number>();
  const out: Accepted[] = [];
  for (const a of order) {
    if (a.c.calls.some((call) => usedCalls.has(call.startIndex))) { why(a.c.helper.name, `one to one: its call site went to another candidate`); continue; }
    const pairs = a.pairs.filter((p) => !usedBodies.some((u) => overlaps(u, p.b)));
    const replacement = a.replacement && !usedBodies.some((u) => overlaps(u, a.replacement!)) ? a.replacement : null;
    if (pairs.length < a.pairs.length || replacement !== a.replacement) {
      const left = score({ ...a, replacement }, pairs) / helperTokens(a.c);
      if ((!pairs.length && !replacement) || left < a.c.options.coverage) { why(a.c.helper.name, `one to one: its evidence went to another candidate (${left.toFixed(2)} left)`); continue; }
    }
    out.push({ ...a, pairs, replacement });
    usedBodies.push(...pairs.map((p) => p.b), ...(replacement ? [replacement] : []));
    for (const call of a.c.calls) usedCalls.add(call.startIndex);
  }
  return out.sort((x, y) => x.order - y.order);
}

type Pair = { a: Node; b: Node; similarity: number };
type Found = { pairs: Pair[]; replacement: Node | null; by?: DecidedBy };

/** One helper and one caller that lost its calls to it (gained them, for an extract): what every rule judges. */
interface Case {
  helper: FunctionInfo; caller: FunctionInfo; callerNew: FunctionInfo; calls: Node[]; call: Node;
  /** The helper's statements; its final return (if any); the statements before it, which must move. */
  stmts: Node[]; ret: Node | null; moved: Node[];
  /** Statements new in the caller, outside closures new to it. */
  fresh: Node[];
  cfg: LanguageConfig; common: Set<string>; options: InlineOptions;
  /** Trial RUBY_SHAPES: the tail was read as a statement, not a value (see valueDropped). */
  tailDropped?: boolean;
}

function makeCase(a: { helper: FunctionInfo; caller: FunctionInfo; callerNew: FunctionInfo; calls: Node[]; oldFns: FunctionInfo[]; newFns: FunctionInfo[]; cfg: LanguageConfig; common: Set<string>; options: InlineOptions; tailAsValue?: boolean }): Case {
  const { helper, caller, callerNew, calls, oldFns, newFns, cfg, common, options } = a;
  const stmts = helper.statements;
  const last = stmts.at(-1);
  // Trial RUBY_SHAPES: an implicit return is no value when every call drops it.
  const tailIsValue = !!a.tailAsValue || !(trial('RUBY_SHAPES') && cfg.id === 'ruby' && last?.type !== 'return' && calls.every((c) => valueDropped(c, cfg)));
  const ret = last && tailIsValue && cfg.isReturn(last, true) ? last : null;
  const tailDropped = !tailIsValue && !!last && cfg.isReturn(last, true);
  const moved = ret ? stmts.slice(0, -1) : stmts;
  const call = calls[0]!;

  // Statements that are new in the caller (not already present before).
  const before = new Set(allStatements(caller.body, cfg).map(key));
  // Code that landed in a named function nested inside the caller (a new
  // `const resolve = async () => { ... }`) went to that function, not into the caller.
  // That includes the statement declaring it (`const f = ...` wraps the function).
  // Only a closure new to the caller: one the helper or the caller already declared
  // can carry moved code along.
  const nested = newFns.filter((f) => f !== callerNew && callerNew.node.startIndex <= f.node.startIndex && f.node.endIndex <= callerNew.node.endIndex);
  const within = (outer: FunctionInfo) => oldFns.filter((f) => f !== outer && outer.node.startIndex <= f.node.startIndex && f.node.endIndex <= outer.node.endIndex).map((f) => f.name);
  const known = new Set([...within(helper), ...within(caller)]);
  const declares = (s: Node, f: FunctionInfo) =>
    !known.has(f.name) && f.node.startIndex >= s.startIndex && f.node.endIndex <= s.endIndex &&
    (f.node.parent?.id === s.id || (f.node.parent?.parent?.id === s.id && /declarator/.test(f.node.parent.type)));
  const fresh = allStatements(callerNew.body, cfg).filter(
    (s) => !before.has(key(s)) && !nested.some((f) => declares(s, f) || (f.node.startIndex <= s.startIndex && s.endIndex <= f.node.endIndex))
  );
  return { helper, caller, callerNew, calls, call, stmts, ret, moved, fresh, cfg, common, options, tailDropped };
}

/** The rule: the helper's statements reappear, one by one, in code new to the caller (and its value at the call's place). */
function byStatements(c: Case): Found | null {
  const { helper, caller, callerNew, calls, call, stmts, ret, moved, fresh, cfg, common, options } = c;
  // A statement the caller gained (or lost) that is closer to one in the caller's other
  // version than to the helper's stayed in the caller, edited: it did not move.
  const callerOwn = changedCallerStatements(caller, callerNew, calls, cfg);
  const pairs = pairStatements(moved, fresh, options.statementSimilarity, common).filter((p) => {
    const t = tokens(p.b);
    return !callerOwn.some((c) => dice(c, t) > p.similarity);
  });
  if (!pairs.length && moved.length) { why(helper.name, 'no statements reappear'); return null; }

  // The return value takes the call's place, inside code that is new in the caller.
  // With several call sites there is no single place, so the calls are just removed.
  const value = ret ? cfg.returnValueOf(ret) : null;
  const afterMoved = pairs.length ? pairs.at(-1)!.b.endIndex : callerNew.body.startIndex;
  const inFresh = (n: Node) => fresh.some((s) => s.startIndex <= n.startIndex && n.endIndex <= s.endIndex);
  // A loosely similar value is evidence only alongside moved statements. On its
  // own it must be close, and an inlined value must keep every name it used:
  // `s.snapshotHost.GetCurrentDirectory()` -> `s.GetCurrentDirectory()` calls
  // something else. (Extracts are left as they are: a call site often keeps
  // part of the old expression, which the hand labels count as real.)
  const check = pairs.length ? 'none' : options.mirrored ? 'sameCalls' : 'keepNames';
  // `const x = helper()` + `return x`: the helper's own `x` took over, so no expression replaced the
  // call. Looking for one anyway would land on some later use of `x` and claim that line.
  const found = value && calls.length === 1 && !assignsToSameName(call, value) ? findReplacement(callerNew.body, value, afterMoved, inFresh, pairs.length ? 0.6 : 0.8, check, call.childForFieldName('arguments'), !pairs.length && helper.body.type !== 'statement_block' && helper.body.parent?.type === 'arrow_function' ? parameterNames(helper) : null, substitutedValue(helper, value, call), !pairs.length && stmts.length === 1 ? caller.body : null, caller.body) : null;
  // Trial RUBY_SHAPES: an edited value is still found where the call took its place in an otherwise unchanged statement.
  const replacement = found ?? (value && calls.length === 1 && trial('RUBY_SHAPES') && cfg.id === 'ruby' ? inPlace(call, value, caller.body, fresh, cfg) : null);
  // No replacement expression: accept only when the call's result was stored in a
  // variable of the same name the helper returned (`const x = helper()` + `return x`),
  // so the helper's own `x` simply took over.
  // Boilerplate statements still count in the total: they cannot be evidence, but the helper is made of them.
  const helperTokens = stmts.reduce((n, s) => n + tokens(s).length, 0) || 1;
  // The tiny-value rule below, for a tail read as a statement: `def finish; close; end` is no evidence.
  if (c.tailDropped && helperTokens < 3) { why(helper.name, 'only a tiny statement reappears'); return null; }
  // When most of the helper's statements came from the caller, its return value
  // may be new (`return true`, `return nil`): the moved code is evidence enough.
  const movedShare = pairs.reduce((n, p) => n + tokens(p.a).length * p.similarity, 0) / helperTokens;
  if (value && !replacement && calls.length === 1 && !assignsToSameName(call, value) && movedShare >= options.coverage) why(helper.name, `accepted without its return value: moved share ${movedShare.toFixed(2)} pairs=${pairs.length} sims=${pairs.map((p) => p.similarity.toFixed(2)).join(',')}`);
  if (value && !replacement && calls.length === 1 && !assignsToSameName(call, value) && movedShare < options.coverage) { why(helper.name, `return value ${value.text.slice(0, 40)} not found in new code`); return null; }

  // Something must really reappear: moved statements, or the returned value at the call's place.
  const valueFound = !!replacement || (value !== null && calls.length === 1 && assignsToSameName(call, value));
  if (!pairs.length && !valueFound) { why(helper.name, 'nothing reappears'); return null; }
  // A returned `false`, `nil` or bare name turning up somewhere is chance, not evidence.
  if (!pairs.length && value && tokens(value).length < 3) { why(helper.name, 'only a tiny return value reappears'); return null; }
  const covered =
    pairs.reduce((n, p) => n + tokens(p.a).length * p.similarity, 0) + (value && valueFound ? tokens(value).length : 0);
  if (covered / helperTokens < options.coverage) { why(helper.name, `coverage ${(covered / helperTokens).toFixed(2)}`); return null; }

  return { pairs, replacement };
}

/** The learned check (`classifier.ts`), with the rules' own guards on the statement pairs it shows. */
function byLearnedCheck(c: Case, ev: ReturnType<typeof evidence>): Found | null {
  const { helper, caller, callerNew, calls, cfg, options } = c;
  if (!likelyMoved(ev.numbers)) return null;
  // The learned check weighs evidence; the guards still apply. Its statement pairs must
  // survive the same tests as the rules' own: not closer to code the caller still has,
  // not still present in the caller as often as before. And a one-line helper is a
  // single value the rules already compare exactly (`a > b` is not `b > a`).
  const callerOwn = changedCallerStatements(caller, callerNew, calls, cfg);
  const pairs = ev.loose.filter((p) => !callerOwn.some((c) => dice(c, tokens(p.b)) > p.similarity) && !stillInCaller(tokens(p.b), helper, caller, callerNew));
  // And at least one statement must really reappear (a strict pair): the learned check
  // rescues near-misses of the rules, not lookalikes (`audit()` resembling a deleted check).
  const strict = pairs.some((p) => p.similarity >= options.statementSimilarity);
  if (!ev.numbers.oneLine && strict && pairs.reduce((n, p) => n + tokens(p.a).length, 0) >= LEARNED_MIN_TOKENS) {
    why(helper.name, `accepted by the learned check (p=${probabilityMoved(ev.numbers).toFixed(3)})`);
    return { pairs, replacement: null, by: 'learned' };
  }
  return null;
}

/** A decision model's answer (bring your own key), never asked about code still in the caller. */
function bySecondOpinion(c: Case, ev: ReturnType<typeof evidence>, ask: (candidate: Candidate) => boolean): Found | null {
  const { helper, caller, callerNew, stmts, options } = c;
  const kind = options.mirrored ? 'extract' : 'inline';
  const code = { helper: helper.node.text, caller: caller.node.text, callerNew: callerNew.node.text };
  // The engine checks the exact half of a move itself: the helper's statements must have left
  // the code that now calls it. A model judging meaning reads a copy as a move (micro tests:
  // copied code still in the caller scored "moved" 0.91), so copies never reach it.
  const helperToks = stmts.reduce((n, st) => n + tokens(st).length, 0) || 1;
  const copiedToks = stmts.reduce((n, st) => {
    const t = tokens(st);
    return t.length >= 4 && stillInCaller(t, helper, caller, callerNew, true) ? n + t.length : n;
  }, 0);
  const copied = currentSetup().secondOpinionCopyCheck !== false && copiedToks / helperToks >= 0.5;
  if (copied) why(helper.name, 'second opinion skipped: the helper\'s code is still in the caller');
  if (!copied && ask({ kind, helper: helper.name, caller: caller.name, code })) {
    why(helper.name, 'accepted by the second opinion');
    // With no statement pair to show, show the block the model's yes is about: the code the caller lost.
    return { pairs: ev.loose.length ? ev.loose : lostBlock(c), replacement: null, by: 'secondOpinion' };
  }
  return null;
}

/** A lost statement this close to one of the caller's own changed statements was edited in place, not moved. */
const IN_PLACE_SIMILARITY = 0.6;

/**
 * The code the caller lost (gained, for an extract) as one block, for a candidate accepted without statement pairs:
 * its first and last statements, paired with the helper's first and last (similarity 0: shown, not evidence).
 * Statements edited in place stay out (they belong to their own edit). Of the runs of adjacent lost statements,
 * the one most like the helper; none when nothing of the helper is in it.
 */
function lostBlock(c: Case): Pair[] {
  const { caller, callerNew, calls, fresh, stmts, cfg } = c;
  const own = changedCallerStatements(caller, callerNew, calls, cfg);
  const lost = new Set(
    outermost(fresh).filter((s) => {
      const t = tokens(s);
      return !own.some((o) => dice(o, t) >= IN_PLACE_SIMILARITY);
    })
  );
  const runs: Node[][] = [];
  let run: Node[] = [];
  for (const s of outermost(allStatements(callerNew.body, cfg)).sort((x, y) => x.startIndex - y.startIndex)) {
    if (lost.has(s)) run.push(s);
    else if (run.length) { runs.push(run); run = []; }
  }
  if (run.length) runs.push(run);
  const helperToks = stmts.flatMap(tokens);
  let best: Node[] = [];
  let bestScore = 0;
  for (const r of runs) {
    const score = dice(helperToks, r.flatMap(tokens));
    if (score > bestScore) { best = r; bestScore = score; }
  }
  if (!best.length) return [];
  const first = best[0]!;
  const last = best.at(-1)!;
  return [{ a: stmts[0]!, b: first, similarity: 0 }, ...(last !== first ? [{ a: stmts.at(-1)!, b: last, similarity: 0 }] : [])];
}


/**
 * The evidence for one candidate (helper + caller) as plain numbers: how much of the helper
 * reappears in the code the caller lost (or gained), how closely, its size, its calls. The
 * learned check in `classifier.ts` weighs exactly these; SEMANTIC_FEATURES=1 logs them for training.
 */
function evidence(a: Case) {
  const { helper, callerNew, calls, stmts, moved, fresh, ret, cfg, common, options } = a;
  const helperToks = stmts.flatMap(tokens);
  const freshToks = outermost(fresh).flatMap(tokens);
  const strict = pairStatements(moved, fresh, options.statementSimilarity, common);
  const loose = pairStatements(moved, fresh, LOOSE_SIMILARITY, common);
  const share = (ps: Array<{ a: Node; similarity: number }>) => ps.reduce((n, p) => n + tokens(p.a).length * p.similarity, 0) / (helperToks.length || 1);
  const value = ret ? cfg.returnValueOf(ret) : null;
  const valueInFresh = value ? nodesWithTokens(callerNew.body, tokens(value)).some((n) => fresh.some((s) => s.startIndex <= n.startIndex && n.endIndex <= s.endIndex)) : false;
  const names = (t: string[]) => new Set(t.filter((x) => /^[A-Za-z_$][\w$]*$/.test(x)));
  const hn = names(helperToks);
  const fn = names(freshToks);
  return {
    loose,
    numbers: {
      helperTokens: helperToks.length, freshTokens: freshToks.length, statements: stmts.length, movedStatements: moved.length,
      strictPairs: strict.length, strictShare: share(strict), strictMeanSim: strict.length ? strict.reduce((n, p) => n + p.similarity, 0) / strict.length : 0,
      loosePairs: loose.length, looseShare: share(loose), bagDice: dice(helperToks, freshToks),
      nameOverlap: hn.size ? [...hn].filter((x) => fn.has(x)).length / hn.size : 0,
      hasValue: !!value, valueTokens: value ? tokens(value).length : 0, valueInFresh,
      calls: calls.length, oneLine: helper.body.type !== 'statement_block' && helper.body.parent?.type === 'arrow_function',
      sizeRatio: freshToks.length ? helperToks.length / freshToks.length : 0,
      extract: !!options.mirrored,
    } satisfies Evidence,
  };
}

/** Statement pairs this loose are shown for a candidate the learned check accepts; they are not evidence on their own. */
const LOOSE_SIMILARITY = 0.3;

/** The learned check needs this much of the helper paired with lost code to have something to show. */
const LEARNED_MIN_TOKENS = 10;

/** Fresh statements not inside another fresh statement. */
function outermost(nodes: Node[]): Node[] {
  return nodes.filter((n) => !nodes.some((m) => m !== n && m.startIndex <= n.startIndex && n.endIndex <= m.endIndex));
}

const CHUNK_MIN_TOKENS = 5;

/** How often code with exactly these tokens occurs in `root` (as a node). */
function occurrences(root: Node, t: string[]): number {
  return t.length >= CHUNK_MIN_TOKENS ? chunkCountsOf(root).get(t.join('\u0000')) ?? 0 : nodesWithTokens(root, t).length;
}

/**
 * Occurrences in the caller's old body, minus those inside the helper when the helper was nested in it, are
 * at least as many as in the caller's new body: this code did not leave the caller.
 */
function stillInCaller(t: string[], helper: FunctionInfo, caller: FunctionInfo, callerNew: FunctionInfo, atLeastOne = false): boolean {
  const own = helper.node.startIndex >= caller.body.startIndex && helper.node.endIndex <= caller.body.endIndex ? occurrences(helper.node, t) : 0;
  const after = occurrences(callerNew.body, t);
  return occurrences(caller.body, t) - own >= (atLeastOne ? Math.max(1, after) : after);
}

/**
 * The caller's statements that changed (gone from its other version), minus those holding a call to the
 * helper: the call takes the moved code's place. A statement closer to one of these than to the helper
 * stayed in the caller, edited; it did not move.
 */
function changedCallerStatements(caller: FunctionInfo, callerNew: FunctionInfo, calls: Node[], cfg: LanguageConfig): string[][] {
  const kept = new Set(allStatements(callerNew.body, cfg).map(key));
  return allStatements(caller.body, cfg)
    .filter((st) => !kept.has(key(st)) && !calls.some((c) => st.startIndex <= c.startIndex && c.endIndex <= st.endIndex))
    .map(tokens);
}

/** Chunk counts per caller body (by tree, then node id), reused across the helpers tried against it. */
const chunkCounts = new WeakMap<object, Map<number, Map<string, number>>>();

/** How often each piece of 5+ tokens occurs in `root`, cached. */
function chunkCountsOf(root: Node): Map<string, number> {
  let perTree = chunkCounts.get(root.tree);
  if (!perTree) chunkCounts.set(root.tree, (perTree = new Map()));
  const cached = perTree.get(root.id);
  if (cached) return cached;
  const m = new Map<string, number>();
  const walk = (n: Node) => {
    const t = tokens(n);
    if (t.length < CHUNK_MIN_TOKENS) return;
    const k = t.join('\u0000');
    m.set(k, (m.get(k) ?? 0) + 1);
    for (const c of n.namedChildren) if (c) walk(c);
  };
  walk(root);
  perTree.set(root.id, m);
  return m;
}

const ALIGN_MIN_TOKENS = 15;
const ALIGN_SHARE = 0.6;

/**
 * Whole pieces of the helper (any syntax node of 5+ tokens) found verbatim in the
 * caller's lost (or gained) code, largest first. This survives statements changing
 * shape on the way (`x = A` in an if/else chain became `return A`), but not
 * scattered common tokens. The body span runs across the fresh statements touched.
 */
function alignedTokens(stmts: Node[], fresh: Node[], helperName: string, side: Node, other: Node, helper: Node): Found | null {
  const top = outermost(fresh);
  if (!stmts.length || !top.length) return null;
  // A piece the caller's other version holds as often as this one did not move: a changed
  // statement can be large (a whole nested `Effect.gen` block) and carry unchanged code along.
  const here = chunkCountsOf(side);
  const there = chunkCountsOf(other);
  // A helper declared inside the caller (common in Effect services) is not the caller's own code.
  const own = helper.startIndex >= other.startIndex && helper.endIndex <= other.endIndex ? chunkCountsOf(helper) : null;
  const kept = new Set([...here].filter(([k, n]) => (there.get(k) ?? 0) - (own?.get(k) ?? 0) >= n).map(([k]) => k));
  const where = new Map<string, number>();
  top.forEach((s, i) => {
    const walk = (n: Node) => {
      const t = tokens(n);
      if (t.length < CHUNK_MIN_TOKENS) return;
      const k = t.join('\u0000');
      if (!where.has(k) && !kept.has(k)) where.set(k, i);
      for (const c of n.namedChildren) if (c) walk(c);
    };
    walk(s);
  });
  let covered = 0;
  const touched = new Set<number>();
  const visit = (n: Node) => {
    const t = tokens(n);
    if (t.length < CHUNK_MIN_TOKENS) return;
    const i = where.get(t.join('\u0000'));
    if (i !== undefined) {
      covered += t.length;
      touched.add(i);
      return;
    }
    for (const c of n.namedChildren) if (c) visit(c);
  };
  for (const s of stmts) visit(s);
  const total = stmts.reduce((n, s) => n + tokens(s).length, 0) || 1;
  const share = covered / total;
  if (covered < ALIGN_MIN_TOKENS || share < ALIGN_SHARE) {
    why(helperName, `chunks found: ${covered} tokens, ${share.toFixed(2)} of helper`);
    return null;
  }
  const order = [...touched].sort((x, y) => x - y);
  const first = top[order[0]!]!;
  const lastTouched = top[order.at(-1)!]!;
  return { pairs: [{ a: stmts[0]!, b: first, similarity: share }, ...(lastTouched !== first ? [{ a: stmts.at(-1)!, b: lastTouched, similarity: share }] : [])], replacement: null };
}

function buildOperation(args: {
  helper: FunctionInfo;
  calls: Node[];
  ret: Node | null;
  pairs: Array<{ a: Node; b: Node }>;
  replacement: Node | null;
  by: DecidedBy;
  oldLines: string[];
}): SemanticDiffOperation & { decidedBy: DecidedBy } {
  const { helper, calls, ret, pairs, replacement, by, oldLines } = args;
  const call = calls[0]!;
  const first = helper.statements[0]!;
  const lastStmt = helper.statements.at(-1)!;
  // The moved code may have changed order: its span runs from the earliest to the latest piece.
  const movedNew = pairs.map((p) => p.b);
  const newFirst = movedNew.length ? movedNew.reduce((x, y) => (y.startIndex < x.startIndex ? y : x)) : undefined;
  const newLast = movedNew.length ? movedNew.reduce((x, y) => (y.endIndex > x.endIndex ? y : x)) : undefined;

  const spans: SemanticDiffOperation['spans'] = [];
  const BODY = spans.push({
    role: 'body',
    relation: 'moved',
    old: [range(pos(first.startPosition), pos(lastStmt.endPosition))],
    new: newFirst && newLast ? [range(pos(newFirst.startPosition), pos(newLast.endPosition))] : [],
    linePairs:
      newFirst && newLast
        ? [{ old: { start: startLine(first), end: endLine(lastStmt) }, new: { start: startLine(newFirst), end: endLine(newLast) } }]
        : [],
  }) - 1;
  const CALL = replacement
    ? spans.push({
        role: 'call',
        relation: 'replaced',
        old: [rangeOf(call)],
        new: [rangeOf(replacement)],
        linePairs: [{ old: { start: startLine(call), end: endLine(call) }, new: { start: startLine(replacement), end: endLine(replacement) } }],
      }) - 1
    : -1;
  const CALL_REMOVED = replacement ? -1 : spans.push({ role: 'call', relation: 'removed', old: calls.map(rangeOf) }) - 1;
  if (replacement) {
    spans.push({ role: 'focus', relation: 'replaced', old: [rangeOf(call)], new: [rangeOf(replacement)], linePairs: [] });
  }
  if (ret?.child(0)) spans.push({ role: 'focus', relation: 'removed', old: [rangeOf(ret.child(0)!)] });
  const CONTAINER = spans.push({ role: 'container', relation: 'removed', old: containerRanges(helper, oldLines) }) - 1;

  const bodyNewStart = newFirst ? startLine(newFirst) : replacement ? startLine(replacement) : startLine(call);
  const callNewEnd = replacement ? endLine(replacement) : newLast ? endLine(newLast) : bodyNewStart;
  const old: SemanticDiffLineRange[] = [];
  if (CALL >= 0) old.push({ start: startLine(call), end: endLine(call), spanIndex: CALL });
  if (CALL_REMOVED >= 0) {
    for (const c of calls) old.push({ start: startLine(c), end: endLine(c), spanIndex: CALL_REMOVED, attachment: { line: bodyNewStart, edge: 'before' } });
  }
  old.push({
    start: withLeadingBlankLines(startLine(helper.node), oldLines),
    end: startLine(first) - 1,
    spanIndex: CONTAINER,
    anchorIndex: 0,
    attachment: { line: bodyNewStart, edge: 'before' },
  });
  old.push({ start: startLine(first), end: endLine(lastStmt), spanIndex: BODY });
  old.push({
    start: endLine(lastStmt) + 1,
    end: endLine(helper.node),
    spanIndex: CONTAINER,
    anchorIndex: 1,
    attachment: { line: callNewEnd, edge: 'after' },
  });
  const added: SemanticDiffLineRange[] = [];
  if (newFirst && newLast) added.push({ start: startLine(newFirst), end: endLine(newLast), spanIndex: BODY });
  if (replacement && CALL >= 0) added.push({ start: startLine(replacement), end: endLine(replacement), spanIndex: CALL });

  const byStart = (a: SemanticDiffLineRange, b: SemanticDiffLineRange) => a.start - b.start;
  return { type: 'inlinedFunction', spans, lines: { old: old.sort(byStart), new: added.sort(byStart) }, decidedBy: by };
}
