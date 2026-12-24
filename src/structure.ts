// Declaration-level changes: moved, renamed, reformatted.
//
// 1. Collect named declarations in both versions (functions, classes, members, ...).
// 2. Pair them: by kind + name first, then unmatched leftovers whose code is
//    identical apart from the name (renamed declarations).
// 3. Within each container, pairs that left their relative order are moved
//    (longest increasing subsequence keeps the most code in place).
// 4. Names that change consistently everywhere become one `renamed` operation.
// 5. Paired declarations with identical tokens and comments but different
//    text are `reformatted`.
import type { Node } from 'web-tree-sitter';
import { brokenTree, isComment, type Declaration, type LanguageConfig } from './parse.ts';
import { rule, trial } from './runtime.ts';
import type { SemDiffOperation } from './symbol-types.ts';
import type {
  SemanticDiffFold,
  SemanticDiffLinePair,
  SemanticDiffOperation,
  SemanticDiffTextRange,
} from './pierre-types.ts';
import { attachedAbove, codeLines, dice, endLine, keepWeights, longestInOrder, pairSameNamed, range, rangeOf, startLine } from './syntax.ts';

interface Entity {
  decl: Declaration;
  key: string;
  /** Kind and name within the parent, without the `#n` that numbers repeats. */
  base: string;
  parent: string;
  tokens: string[];
  identifiers: Node[];
  comments: string[];
  /** Tokens and comments in source order: equal means only whitespace changed. */
  seq: string;
  text: string;
  /** The parent key its members get (its own key, or one shared by every reopening of a Ruby class or every container of a Swift type). */
  scope: string;
  /** The declaration whose members it is. */
  holder: Entity | null;
}

export interface StructureResult {
  operations: SemDiffOperation[];
  folds: SemanticDiffFold[];
  /** Old-side lines (doc comments included) of every declaration paired across versions. */
  paired: Array<{ start: number; end: number }>;
  /**
   * Indices into `operations` of `reformatted` claims whose words changed (rule REFORMAT_WORDS): text inside a
   * node that no token covers, such as a Python string's words around an escape, differs. The caller drops them
   * at the end, like a held-back claim, so every other pass sees the same operations either way.
   */
  wordsChanged: Set<number>;
  /**
   * Declarations paired and kept in place (not moved): old node start offset to new node start offset, at every level.
   * The line diff anchors on exactly these (rule ANCHOR_KEPT), so the patch and the moves agree on what stayed.
   */
  kept: Map<number, number>;
}

function leaves(n: Node, cfg: LanguageConfig) {
  const tokens: string[] = [];
  const identifiers: Node[] = [];
  const comments: string[] = [];
  // `seq` also records the tree's shape: equal tokens can still parse differently
  // (`return x` vs `return` + newline + `x`, where an automatic semicolon or Go's
  // newline rule changes the meaning), and formatting never changes the tree.
  const seq: string[] = [];
  // Iterative: very deep trees (generated or fuzzed code) would overflow the stack.
  const stack: Array<Node | null> = [n];
  while (stack.length) {
    const x = stack.pop();
    if (x === null) {
      seq.push('\u0003');
      continue;
    }
    if (!x) continue;
    if (isComment(x)) {
      comments.push(x.text.trim());
      seq.push(x.text.trim());
      continue;
    }
    const ts = cfg.id === 'typescript' || cfg.id === 'tsx';
    if (ts && prettierOnly(x)) {
      // Tokens a formatter adds or drops without changing the code: kept as tokens, left out of the shape.
      if (x.childCount === 0) tokens.push(x.text);
      else for (let i = x.childCount - 1; i >= 0; i--) { const c = x.child(i); if (c && c.isNamed) stack.push(c); else if (c) tokens.push(c.text); }
      continue;
    }
    // A token the grammar calls missing on a correct tree is not part of the code.
    if (x.isMissing && cfg.harmlessMissing?.has(x.type)) continue;
    if (cfg.id === 'ruby' && rubyLayoutOnly(x)) continue;
    if (x.childCount === 0) {
      // A written `;` ending a JS/TS statement equals an inserted one; where the
      // line break would split the statement differently, the tree shape differs.
      const terminator = SAME_QUOTES.has(cfg.id) && cfg.id !== 'python' && x.type === ';' && x.parent?.lastChild?.startIndex === x.startIndex && /statement|declaration/.test(x.parent.type);
      if (terminator) tokens.push(x.text);
      else if (x.text.length) {
        tokens.push(x.text);
        // Ruby's `{ ... }` block is `do ... end` (the tree already says which call each one belongs to).
        if (cfg.id === 'ruby' && x.parent?.type === 'block' && (x.type === '{' || x.type === '}')) {
          seq.push(x.type === '{' ? 'do' : 'end');
          continue;
        }
        // 'a' and "a" are the same string where both quote styles mean the same (TS, Python), and in
        // Ruby when the text holds no escape and no `#` (nothing a double quote would read differently).
        seq.push((SAME_QUOTES.has(cfg.id) || (cfg.id === 'ruby' && rubyPlainString(x.parent))) && (x.text === "'" || x.text === '"') && x.parent?.type === 'string' ? '\u0004quote' : x.text);
      } else seq.push(x.type === ';' ? ';' : `\u0001${x.type}`); // zero-width: an inserted semicolon equals a written one
      if (cfg.identifierTypes.has(x.type) && !cfg.notAName?.(x)) identifiers.push(x);
      // `return` (or `yield`, `break`, `continue`) and a line break ends the statement in
      // JS/TS, whatever follows; the parser does not always show it (`return` + newline + JSX).
      const next = x.nextSibling;
      if ((cfg.id === 'typescript' || cfg.id === 'tsx') && /^(return|yield|break|continue)$/.test(x.type) && next && next.type !== ';' && next.startPosition.row > x.endPosition.row) seq.push('\u0005break');
      continue;
    }
    seq.push(`\u0002${cfg.id === 'ruby' ? (RUBY_SAME_NODE[x.type] ?? x.type) : x.type}`);
    stack.push(null);
    for (let i = x.childCount - 1; i >= 0; i--) stack.push(x.child(i));
  }
  return { tokens, identifiers, comments, seq: withoutTrailingCommas(seq).join('\u0000') };
}

/**
 * Formatter-only syntax in TypeScript/JavaScript, which Prettier adds or removes:
 * - a leading `|` or `&` on a wrapped union or intersection type;
 * - parentheses around a lone arrow parameter (`x => x` / `(x) => x`) and around JSX;
 * - `;` or `,` separating interface, object-type and class members (a line break does the same).
 * A wrapper node returns true to be walked through without its own marker or punctuation.
 */
function prettierOnly(x: Node): boolean {
  const p = x.parent;
  if (x.childCount === 0) {
    if ((x.type === '|' || x.type === '&') && p && /^(union_type|intersection_type)$/.test(p.type) && p.firstChild?.id === x.id) return true;
    if ((x.type === ';' || x.type === ',') && p && /^(object_type|interface_body|class_body)$/.test(p.type)) return true;
    return false;
  }
  if (x.type === 'parenthesized_expression' && x.namedChildCount === 1 && /^jsx_/.test(x.namedChild(0)?.type ?? '')) return true;
  // `| 'a' | 'b'`: the leading bar wraps the first member in a union of its own.
  if (/^(union_type|intersection_type)$/.test(x.type) && x.namedChildCount === 1 && /^[|&]$/.test(x.firstChild?.type ?? '')) return true;
  if (x.type === 'formal_parameters' && p?.type === 'arrow_function' && x.namedChildCount === 1) {
    const only = x.namedChild(0);
    if (only?.type === 'required_parameter' && only.namedChildCount === 1 && only.namedChild(0)?.type === 'identifier') return true;
  }
  if (x.type === 'required_parameter' && p?.type === 'formal_parameters' && p.parent?.type === 'arrow_function' && p.namedChildCount === 1 && x.namedChildCount === 1 && x.namedChild(0)?.type === 'identifier') return true;
  return false;
}

/**
 * Ruby syntax that only lays code out: `;` (a line break does the same), the optional `then` and
 * loop `do` keywords, and the parentheses of an argument list when no block is attached
 * (`log(message)` / `log message`). The tree's shape is still compared.
 */
function rubyLayoutOnly(x: Node): boolean {
  if (x.childCount !== 0 || x.isNamed) return false;
  const p = x.parent;
  if (x.type === ';') return true;
  if (x.type === 'then' && p?.type === 'then') return true;
  if (x.type === 'do' && p?.type === 'do') return true;
  if ((x.type === '(' || x.type === ')') && p?.type === 'argument_list') return !p.parent?.childForFieldName('block');
  return false;
}
/** A Ruby string literal whose text reads the same in single and double quotes. */
const rubyPlainString = (s: Node | null) => !!s && s.type === 'string' && s.namedChildren.every((c) => c?.type === 'string_content') && !/[\\#]/.test(s.text.slice(1, -1));
/** Ruby node types that mean the same: a `{ ... }` block and a `do ... end` block, with their bodies. */
const RUBY_SAME_NODE: Record<string, string> = { block: 'do_block', block_body: 'body_statement' };

/**
 * A comma right before a closing bracket changes nothing (formatters add one when
 * they wrap a list vertically). A Python one-element tuple `(a,)` still differs
 * from `(a)`: it parses as a different node.
 */
const SAME_QUOTES = new Set(['typescript', 'tsx', 'python']);

function withoutTrailingCommas(seq: string[]): string[] {
  return seq.filter((t, i) => {
    if (t !== ',') return true;
    let j = i + 1;
    while (seq[j] === '\u0003') j++;
    return !(seq[j] === ')' || seq[j] === ']' || seq[j] === '}' || seq[j] === '>');
  });
}

/**
 * The words no token holds: the text inside a node between its children (a Python string's content around an
 * escape sequence, `"a \\n b"` holds only `\\n` as a token). Words only (letters, digits, `_`), so wrapping and
 * spacing change nothing and any changed word does; symbols there are mostly layout the grammar leaves out of the
 * tree (Swift's optional `;`, Rust's raw-string `#`). Comments are whole tokens already.
 */
function gapWords(n: Node): string {
  const out: string[] = [];
  const stack: Node[] = [n];
  while (stack.length) {
    const x = stack.pop()!;
    if (x.childCount === 0 || isComment(x)) continue;
    const text = x.text;
    let at = x.startIndex;
    const gap = (end: number) => {
      if (end > at) out.push(...(text.slice(at - x.startIndex, end - x.startIndex).match(/[\p{L}\p{N}_]+/gu) ?? []));
    };
    const kids = x.children.filter((c): c is Node => !!c);
    for (const c of kids) {
      gap(c.startIndex);
      at = Math.max(at, c.endIndex);
    }
    gap(x.endIndex);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return out.join('\u0000');
}
const declGapWords = (d: Declaration) => gapWords(d.node) + (d.tail ? '\u0001' + gapWords(d.tail) : '');

/** A declaration's text, through its tail (a Ruby heredoc body after it). */
const declText = (d: Declaration, source: string) => (d.tail ? source.slice(d.node.startIndex, d.tail.endIndex) : d.node.text);
/** Last line of a declaration, through its tail. */
const declEnd = (d: Declaration) => endLine(d.tail ?? d.node);
function declLeaves(d: Declaration, cfg: LanguageConfig) {
  const a = leaves(d.node, cfg);
  if (!d.tail) return a;
  const b = leaves(d.tail, cfg);
  return { tokens: [...a.tokens, ...b.tokens], identifiers: [...a.identifiers, ...b.identifiers], comments: [...a.comments, ...b.comments], seq: a.seq + '\u0000' + b.seq };
}

const reopens = (cfg: LanguageConfig, d: Declaration) => (cfg.id === 'ruby' && /^(class|module|singleton_class)$/.test(d.kind)) || !!cfg.typeOf?.(d);

function collect(root: Node, cfg: LanguageConfig): Entity[] {
  const out: Entity[] = [];
  const source = root.text;
  const seen = new Map<string, number>();
  const visit = (container: Node, parent: string, holder: Entity | null) => {
    for (const decl of cfg.declarationsIn(container)) {
      // Getters/setters share a name; so can overloads. Number repeats so keys stay unique.
      const accessor = decl.node.children.find((c) => c?.type === 'get' || c?.type === 'set')?.type ?? '';
      const base = `${parent}/${decl.kind}:${accessor}${decl.name}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      const key = n ? `${base}#${n}` : base;
      // A Ruby class reopened in the file (`class Foo` twice) is one class: its members share one scope.
      // A Swift type and its extensions in the file are one type: their members share one scope.
      const scope = cfg.typeOf?.(decl) ? `${parent}/type:${cfg.typeOf(decl)}` : reopens(cfg, decl) ? base : key;
      const e: Entity = { decl, key, base: `${decl.kind}:${accessor}${decl.name}`, parent, text: declText(decl, source), ...declLeaves(decl, cfg), scope, holder };
      out.push(e);
      if (decl.members) visit(decl.members, scope, e);
    }
  };
  visit(root, '', null);
  return out;
}

/**
 * Trial EXT_BY_MEMBERS. For deciding which members crossed into another container, the containers of one type (Swift
 * extensions) whose header pairing is missing or ambiguous pair by where their paired members went: an extension whose
 * header changed (`_RopeElement` -> `RopeElement`, a conformance added), or two extensions with one header, are still
 * the container their members stayed in. A container with a header found once on each side keeps its pairing, so a
 * member moved from the type's body into a new extension still crossed. Among the open containers of one type and
 * kind, the old and new ones holding the most paired members in common pair first, one to one (ties: the pairing by
 * header, then file order); an open container left over keeps its pairing by header if that partner is still free.
 * Only `holders` changes.
 */
function pairContainersByMembers(pairs: Array<[Entity, Entity]>, olds: Entity[], news: Entity[], holders: Map<Entity, Entity>, cfg: LanguageConfig): void {
  const isContainer = (e: Entity) => !!cfg.typeOf!(e.decl);
  const oldC = olds.filter(isContainer);
  const newC = news.filter(isContainer);
  const count = (list: Entity[]) => {
    const m = new Map<string, number>();
    for (const e of list) m.set(`${e.parent}\u0000${e.base}`, (m.get(`${e.parent}\u0000${e.base}`) ?? 0) + 1);
    return (e: Entity) => m.get(`${e.parent}\u0000${e.base}`) ?? 0;
  };
  const inOld = count(oldC);
  const inNew = count(newC);
  const byHeader = new Map(oldC.flatMap((e) => (holders.has(e) ? [[e, holders.get(e)!] as [Entity, Entity]] : [])));
  const pairedNew = new Set(byHeader.values());
  const ambiguous = (e: Entity) => inOld(e) > 1 || inNew(e) > 1;
  const openOld = new Set(oldC.filter((e) => !byHeader.has(e) || ambiguous(e) || ambiguous(byHeader.get(e)!)));
  const openNew = new Set(newC.filter((e) => !pairedNew.has(e) || ambiguous(e)));
  for (const [a, b] of byHeader) if (openOld.has(a)) openNew.add(b);
  const typeKey = (e: Entity) => `${e.parent}\u0000${e.decl.kind}\u0000${cfg.typeOf!(e.decl)}`;
  const flow = new Map<Entity, Map<Entity, number>>();
  for (const [a, b] of pairs) {
    const ha = a.holder;
    const hb = b.holder;
    if (!ha || !hb || !openOld.has(ha) || !openNew.has(hb) || typeKey(ha) !== typeKey(hb)) continue;
    const m = flow.get(ha) ?? new Map<Entity, number>();
    m.set(hb, (m.get(hb) ?? 0) + 1);
    flow.set(ha, m);
  }
  if (!flow.size) return;
  const order = new Map<Entity, number>([...olds, ...news].map((e, i) => [e, i]));
  const cand: Array<[number, number, Entity, Entity]> = [];
  for (const [ha, m] of flow) for (const [hb, n] of m) cand.push([n, byHeader.get(ha) === hb ? 1 : 0, ha, hb]);
  cand.sort((x, y) => y[0] - x[0] || y[1] - x[1] || order.get(x[2])! - order.get(y[2])! || order.get(x[3])! - order.get(y[3])!);
  const usedNew = new Set<Entity>();
  const result = new Map<Entity, Entity>();
  for (const [, , ha, hb] of cand) {
    if (result.has(ha) || usedNew.has(hb)) continue;
    result.set(ha, hb);
    usedNew.add(hb);
  }
  for (const ha of openOld) {
    if (result.has(ha)) continue;
    const hb = byHeader.get(ha);
    if (hb && !usedNew.has(hb)) {
      result.set(ha, hb);
      usedNew.add(hb);
    }
  }
  for (const ha of openOld) {
    const hb = result.get(ha);
    if (hb) holders.set(ha, hb);
    else holders.delete(ha);
  }
}

/**
 * If `a` becomes `b` by consistently swapping identifiers (each old name maps to
 * exactly one new name), return that mapping; otherwise null.
 */
function identifierSubstitution(a: Entity, b: Entity): Map<string, string> | null {
  if (a.tokens.length !== b.tokens.length) return null;
  const ids = new Set(a.identifiers.map((n) => n.text));
  const map = new Map<string, string>();
  for (let i = 0; i < a.tokens.length; i++) {
    const x = a.tokens[i]!;
    const y = b.tokens[i]!;
    if (x === y) continue;
    if (!ids.has(x)) return null;
    const prev = map.get(x);
    if (prev !== undefined && prev !== y) return null;
    map.set(x, y);
  }
  return map;
}

/** The statements inside a declaration that hold no block of their own, in order, plus its first line. */
function simpleStatements(decl: Node, cfg: LanguageConfig): Entity[] {
  const out: Node[] = [];
  const isBlock = (n: Node) => /block|body|suite|^statements$/.test(n.type);
  const walk = (n: Node): boolean => {
    // Returns whether `n` holds a block; statements of a block that hold none are collected.
    let holds = false;
    for (const c of n.namedChildren) {
      if (!c) continue;
      const inner = walk(c);
      if (isBlock(n) && !inner && !isBlock(c) && !isComment(c)) out.push(c);
      holds ||= inner || isBlock(c);
    }
    return holds;
  };
  walk(decl);
  out.sort((x, y) => x.startIndex - y.startIndex);
  return out.map((c) => ({ ...leaves(c, cfg), decl: { node: c, kind: 'statement', name: '' } }) as unknown as Entity);
}

/** Whole lines of a declaration, from the start of its first line to the start of the line after it. */
const lineRange = (n: Node): SemanticDiffTextRange => range({ line: startLine(n), character: 0 }, { line: endLine(n) + 1, character: 0 });

/** Lines that differ between two texts once their common first and last lines are set aside (1-based, relative). */
function changedLines(a: string, b: string) {
  const la = a.split('\n');
  const lb = b.split('\n');
  let head = 0;
  while (head < la.length && head < lb.length && la[head] === lb[head]) head++;
  let tail = 0;
  while (tail < la.length - head && tail < lb.length - head && la[la.length - 1 - tail] === lb[lb.length - 1 - tail]) tail++;
  return { old: { start: head + 1, end: la.length - tail }, new: { start: head + 1, end: lb.length - tail } };
}

/**
 * `keptLines` (trial DUP_TIEBREAK): the line diff's unchanged lines, old line to new line. Equally similar same-named
 * declarations pair first where the line diff keeps one unchanged in place.
 */
export function detectStructure(oldRoot: Node, newRoot: Node, cfg: LanguageConfig, keptLines?: Map<number, number>): StructureResult {
  const olds = collect(oldRoot, cfg);
  const news = collect(newRoot, cfg);
  const pairs: Array<[Entity, Entity]> = [];
  const usedOld = new Set<Entity>();
  const usedNew = new Set<Entity>();

  // Pair level by level: top-level declarations, then the members of each paired
  // class, so members pair only with members of the matching class.
  const byParentKey = (list: Entity[]) => {
    const m = new Map<string, Entity[]>();
    for (const e of list) m.set(e.parent, [...(m.get(e.parent) ?? []), e]);
    return m;
  };
  const oldKids = byParentKey(olds);
  const newKids = byParentKey(news);
  // Where one type spreads over several containers (Swift extensions), repeated containers pair by
  // which members they hold, not by their code: a long method moved from one to the other would
  // otherwise pull the pairing across.
  const held = new Map<Entity, string[]>();
  for (const e of [...olds, ...news]) if (e.holder) held.set(e.holder, [...(held.get(e.holder) ?? []), e.base]);
  const similarBy = (e: Entity) => (cfg.typeOf?.(e.decl) ? (held.get(e) ?? []) : [...(attachedAbove(e.decl.node, cfg.attachedTypes).match(/\S+/g) ?? []), ...e.tokens]);
  const levels = new Set<string>();
  const pairLevel = (oldParent: string, newParent: string) => {
    // Reopenings of one Ruby class, or the containers of one Swift type, share a scope: its members pair once.
    const level = `${oldParent}\u0000${newParent}`;
    if (levels.has(level)) return;
    levels.add(level);
    const inPlace = keptLines ? (a: Entity, b: Entity) => keptLines.get(startLine(a.decl.node)) === startLine(b.decl.node) : undefined;
    for (const [a, b] of pairSameNamed(oldKids.get(oldParent) ?? [], newKids.get(newParent) ?? [], (e) => e.base, similarBy, inPlace)) {
      pairs.push([a, b]);
      usedOld.add(a);
      usedNew.add(b);
      if (a.decl.members && b.decl.members) pairLevel(a.scope, b.scope);
    }
  };
  pairLevel('', '');
  // Renamed declarations: same container and kind, identical apart from consistently swapped names.
  for (const a of olds) {
    if (usedOld.has(a)) continue;
    // Trial IMPORT_NO_RENAME: an import names something else when its last segment changes
    // (`runtime.ReadOnlyComposable` -> `runtime.currentComposer`): two imports are never one renamed declaration.
    if (a.decl.kind === 'import' && trial('IMPORT_NO_RENAME')) continue;
    for (const b of news) {
      if (usedNew.has(b) || b.parent !== a.parent || b.decl.kind !== a.decl.kind) continue;
      const sub = identifierSubstitution(a, b);
      // The declared name changes, plus at most one other name: more than that is a different declaration.
      // A short declaration (`type Path string`) has too little else to go on: only its name may change.
      const limit = a.tokens.length >= 12 ? 2 : 1;
      // The other name must be the declaration's own (a parameter or local renamed along);
      // `getWidth` -> `getHeight` reading `r.width` -> `r.height` is a different function.
      const own = (x: string) => a.identifiers.some((id) => id.text === x && isDeclarationName(id));
      const declared = a.decl.name.split('.').at(-1)!;
      if (sub && sub.get(declared) !== undefined && sub.size <= limit && [...sub.keys()].every((x) => x === declared || own(x))) {
        pairs.push([a, b]);
        usedOld.add(a);
        usedNew.add(b);
        break;
      }
    }
  }

  const operations: SemDiffOperation[] = [];
  const folds: SemanticDiffFold[] = [];

  // Moves: within each container, keep the longest run that stayed in order.
  const moved = new Set<Entity>();
  const keptInPlace = new Map<number, number>();
  const byParent = new Map<string, Array<[Entity, Entity]>>();
  for (const p of pairs) if (p[0].parent === p[1].parent) byParent.set(p[0].parent, [...(byParent.get(p[0].parent) ?? []), p]);
  const holders = new Map<Entity, Entity>(pairs);
  if (cfg.typeOf && trial('EXT_BY_MEMBERS')) pairContainersByMembers(pairs, olds, news, holders, cfg);
  for (const group of byParent.values()) {
    const ordered = [...group].sort((p, q) => p[0].decl.node.startIndex - q[0].decl.node.startIndex);
    // A member now in another reopening of its Ruby class, or another container of its Swift type, moved, whatever the order says.
    const crossed = (p: [Entity, Entity]) => !!p[0].holder && reopens(cfg, p[0].holder.decl) && holders.get(p[0].holder) !== p[1].holder;
    const stay = ordered.map((p, i) => i).filter((i) => !crossed(ordered[i]!));
    const starts = stay.map((i) => ordered[i]![1].decl.node.startIndex);
    const inOrder = longestInOrder(
      starts,
      keepWeights(
        starts,
        stay.map((i) => codeLines(ordered[i]![0].decl, cfg)),
        cfg.moveEditedFirst ? stay.map((i) => ordered[i]![0].text === ordered[i]![1].text) : undefined,
        rule('RENAME_LOSES_TIES') ? stay.map((i) => ordered[i]![0].decl.name === ordered[i]![1].decl.name) : undefined
      )
    );
    const keep = new Set([...inOrder].map((k) => stay[k]!));
    for (const i of keep) keptInPlace.set(ordered[i]![0].decl.node.startIndex, ordered[i]![1].decl.node.startIndex);
    ordered.forEach(([a, b], i) => {
      if (keep.has(i)) return;
      moved.add(a);
      const na = a.decl.node;
      const nb = b.decl.node;
      if (cfg.marksOf && cfg.marksOf(na) !== cfg.marksOf(nb)) return;
      // The doc comment directly above a declaration moves with it.
      const da = docStart(na, cfg);
      const db = docStart(nb, cfg);
      const same = a.seq === b.seq && docText(na, da, cfg) === docText(nb, db, cfg);
      // The key includes the occurrence number within this scope. The last Python definition wins.
      const rebound = same && cfg.id === 'python' && a.decl.kind === 'function_definition' && a.key !== b.key;
      const pair: SemanticDiffLinePair = { old: { start: da, end: declEnd(a.decl) }, new: { start: db, end: declEnd(b.decl) } };
      const index = operations.push({
        type: same ? 'moved' : 'movedWithEdit',
        ...(rebound ? { reviewReason: 'pythonDefinitionOrder' } : {}),
        spans: [
          {
            role: 'root',
            relation: 'moved',
            old: [range({ line: da, character: 0 }, { line: declEnd(a.decl) + 1, character: 0 })],
            new: [range({ line: db, character: 0 }, { line: declEnd(b.decl) + 1, character: 0 })],
            linePairs: [pair],
          },
        ],
        lines: { old: [{ ...pair.old, spanIndex: 0 }], new: [{ ...pair.new, spanIndex: 0 }] },
      }) - 1;
      if (same) {
        const n = pair.old.end - pair.old.start + 1;
        folds.push({ old: pair.old, operations: [index], counts: { moved: n, edited: 0, removed: 0 } });
      }
    });
  }

  // Renames: merge every consistent substitution; keep names that never conflict.
  const renames = new Map<string, string>();
  const conflicted = new Set<string>();
  // Top-level statements that declare nothing (`test('...', () => { ... })`, `app.get(...)`)
  // hold code too: pair them in order, when alike, as a source of renames only.
  const loose = (root: Node, list: Entity[]) => {
    const declared = new Set(list.map((e) => e.decl.node.startIndex));
    return root.namedChildren
      .filter((c): c is Node => !!c && !isComment(c) && !declared.has(c.startIndex))
      .map((c) => ({ ...leaves(c, cfg), decl: { node: c, kind: 'statement', name: '' } }) as unknown as Entity);
  };
  const looseOld = loose(oldRoot, olds);
  const looseNew = loose(newRoot, news);
  const loosePairs: Array<[Entity, Entity]> = [];
  let from = 0;
  for (const a of looseOld) {
    for (let j = from; j < Math.min(looseNew.length, from + 5); j++) {
      const b = looseNew[j]!;
      if (b.tokens.length === a.tokens.length && identifierSubstitution(a, b)) {
        loosePairs.push([a, b]);
        from = j + 1;
        break;
      }
    }
  }
  // A paired declaration that was also edited (`rate` -> `taxRate` in a function whose discount
  // changed too) does not read the same as a whole, but its statements still can: pair them in
  // order, when alike, as a source of renames only. Which lines a rename may own is decided
  // below, line by line; a line that changed in any other way stays an edit.
  const innerPairs: Array<[Entity, Entity]> = [];
  if (rule('INNER_RENAMES')) {
    for (const [a, b] of pairs) {
      if (a.decl.members || a.seq === b.seq || identifierSubstitution(a, b)) continue;
      const sa = simpleStatements(a.decl.node, cfg);
      const sb = simpleStatements(b.decl.node, cfg);
      let at = 0;
      for (const x of sa) {
        for (let j = at; j < Math.min(sb.length, at + 5); j++) {
          const y = sb[j]!;
          if (y.tokens.length === x.tokens.length && identifierSubstitution(x, y)) {
            innerPairs.push([x, y]);
            at = j + 1;
            break;
          }
        }
      }
    }
  }
  // Names whose only evidence is a statement inside an edited declaration.
  const innerOnly = new Set<string>();
  const inner = new Set(innerPairs);
  for (const pair of [...pairs, ...loosePairs, ...innerPairs]) {
    const [a, b] = pair;
    // Classes and interfaces are judged through their members, which are paired on their own.
    if (a.decl.members) continue;
    const sub = identifierSubstitution(a, b);
    if (!sub) continue;
    for (const [x, y] of sub) {
      if (inner.has(pair)) {
        // Never against what whole declarations say, and new names only.
        if (renames.has(x)) continue;
        innerOnly.add(x);
      }
      if (renames.has(x) && renames.get(x) !== y) conflicted.add(x);
      renames.set(x, y);
    }
  }
  const oldIndex = renames.size ? identifierIndex(oldRoot, cfg) : new Map<string, Node[]>();
  const newIndex = renames.size ? identifierIndex(newRoot, cfg) : new Map<string, Node[]>();
  // Each use must stay inside the same declaration: a use in a deleted function
  // and one in an unrelated new function only look alike by position.
  const partner = new Map<Entity, Entity>(pairs);
  const innermost = (list: Entity[], n: Node) => {
    let best: Entity | null = null;
    for (const e of list) {
      const d = e.decl.node;
      if (d.startIndex <= n.startIndex && n.endIndex <= d.endIndex && (!best || d.startIndex >= best.decl.node.startIndex)) best = e;
    }
    return best;
  };
  const accepted = new Map<string, { oldIds: Node[]; newIds: Node[] }>();
  const guards = trial('RENAME_GUARDS');
  for (const [from, to] of renames) {
    if (conflicted.has(from)) continue;
    // A renamed name is gone afterwards and its new name was not there before.
    // Otherwise names only shifted against each other (one item deleted from
    // a list and another added further down pairs every name in between).
    // A variable and a property spelled the same are different things: renaming a
    // local `name` does not rename `user.name`. Only uses of the declared kind count.
    const declKinds = new Set((oldIndex.get(from) ?? []).filter(isDeclarationName).map(kindOf));
    const sameKind = (ids: Node[] | undefined) => (ids ?? []).filter((n) => declKinds.has(kindOf(n)));
    if (sameKind(newIndex.get(from)).length || sameKind(oldIndex.get(to)).length) continue;
    // A field's uses are those reached through its own type (`this.value`, `opts.headers`
    // with `opts: RequestOptions`), not the same-named property of another object
    // (`input.value`, `document.title`, a `{ headers }` key passed to fetch).
    const ownUses = (ids: Node[], index: Map<string, Node[]>) => {
      const decl = ids.find(isDeclarationName);
      const owner = decl ? ownerTypeName(decl) : null;
      return owner === null ? ids : ids.filter((n) => isDeclarationName(n) || reachedThrough(n, owner, index));
    };
    const oldIds = ownUses(sameKind(oldIndex.get(from)), oldIndex);
    const newIds = ownUses(sameKind(newIndex.get(to)), newIndex);
    if (guards) {
      // Trial RENAME_GUARDS, targeted: renames where the name now stands for something else.
      // A Ruby global (`$stdout` -> `$stderr`) is never declared here: switching it switches what the code talks to.
      if (cfg.id === 'ruby' && from.startsWith('$')) continue;
    }
    // Every occurrence must have a counterpart, or this is not a clean rename.
    if (!oldIds.length || oldIds.length !== newIds.length) continue;
    // A name used once (`Once` -> `OnceExit`) is a different thing, not a rename.
    if (oldIds.length < 2) continue;
    // A rename changes a name declared in this file; swapping one property access
    // (`user.email` -> `user.mail`) is an edit, not a rename.
    if (!oldIds.some(isDeclarationName)) continue;
    // A field or parameter that also changed type was replaced, not renamed
    // (`toPath func(string) Path` -> `caseSensitivity CaseSensitivity`).
    if (oldIds.some((o, i) => isDeclarationName(o) && declaredTypeChanged(o, newIds[i]!, from, to))) continue;
    if (guards) {
      // A parameter that changed place in its list is another parameter (`{ (a, b) in }` -> `{ (b, a) in }`).
      if (oldIds.some((o, i) => { if (!isDeclarationName(o)) return false; const a = parameterIndex(o); const b = parameterIndex(newIds[i]!); return a !== null && b !== null && a !== b; })) continue;
      // A value built from another class (`networkObserver = NetworkObserver(...)` -> `systemCallbacks = SystemCallbacks(...)`)
      // was replaced, unless that class was renamed too.
      if (oldIds.some((o, i) => isDeclarationName(o) && constructedTypeChanged(o, newIds[i]!, renames, cfg))) continue;
    }
    // A declaration renamed and also edited is not paired, but is still this rename's own declaration.
    const counterpartOf = (e: Entity) =>
      partner.get(e) ?? (e.decl.name.split('.').at(-1) === from ? news.find((x) => x.parent === e.parent && x.decl.kind === e.decl.kind && x.decl.name === e.decl.name.replace(new RegExp(`${from}$`), to)) : undefined);
    if (oldIds.some((o, i) => { const e = innermost(olds, o); const f = innermost(news, newIds[i]!); return e ? counterpartOf(e) !== f : f !== null; })) continue;
    accepted.set(from, { oldIds, newIds });
  }
  // A name found only inside an edited declaration is a rename when the thing named is plainly the
  // same: a variable or parameter whose own declaration reads the same apart from renames. A new
  // name bound to something else (`typeChecker` -> `typeCheckerUtils`, another service; `entityTasks`
  // -> `openTasks`, now a count) is a replacement; so is a function whose body also changed.
  const declarationOf = (id: Node) => {
    let p = id.parent!;
    while (p.parent && /pattern$|_list$/.test(p.type)) p = p.parent;
    return p;
  };
  // Only a rename's own uses may differ: `logDirs = config.logDirs()` -> `absoluteLogDirs =
  // config.absoluteLogDirs()` also calls another method, spelled like the variable.
  const sameDeclaration = (o: Node, n: Node) => {
    const d = declarationOf(o);
    const a = leaves(d, cfg).tokens;
    const b = leaves(declarationOf(n), cfg).tokens;
    if (a.length !== b.length) return false;
    const swapped = new Map<string, number>();
    for (let i = 0; i < a.length; i++) {
      const t = a[i]!;
      if (t === b[i]) continue;
      if (!accepted.has(t) || renames.get(t) !== b[i]) return false;
      // A name after a dot is another object's member, whatever the grammar calls it.
      if (i > 0 && /^(\.|->|::|\?\.|&\.)$/.test(a[i - 1]!)) return false;
      swapped.set(t, (swapped.get(t) ?? 0) + 1);
    }
    for (const [t, count] of swapped) {
      const own = accepted.get(t)!.oldIds.filter((id) => d.startIndex <= id.startIndex && id.endIndex <= d.endIndex).length;
      if (own !== count) return false;
    }
    return true;
  };
  const NOT_A_VARIABLE = /function|method|class|interface|struct|enum|trait|constructor|type_alias|impl/;
  // Until nothing more is dropped: a declaration may lean on another rename that is dropped later.
  for (let dropped = true; dropped; ) {
    dropped = false;
    for (const [from, { oldIds, newIds }] of [...accepted]) {
      if (!innerOnly.has(from)) continue;
      if (oldIds.some((o, i) => isDeclarationName(o) && (NOT_A_VARIABLE.test(o.parent!.type) || !sameDeclaration(o, newIds[i]!)))) {
        accepted.delete(from);
        dropped = true;
      }
    }
  }
  // A line belongs to a rename only when renaming is its only change; a line
  // that also changed behaviour (`n < LIMIT` -> `n <= MAX`) stays a plain edit.
  // A shorthand key (`{ timeout }` -> `{ delay }`) also renames an object key.
  const oldText = oldRoot.text.split('\n');
  const newText = newRoot.text.split('\n');
  const words = (l: string) => l.match(/[\p{L}\p{N}_$]+|\S/gu) ?? [];
  // The check swaps exactly the rename's own uses on the line, not every word spelled the same.
  const usesOnLine = new Map<number, Array<{ col: number; len: number; to: string }>>();
  for (const [from, { oldIds }] of accepted) {
    for (const o of oldIds) {
      if (o.startPosition.row !== o.endPosition.row) continue;
      const l = startLine(o);
      usesOnLine.set(l, [...(usesOnLine.get(l) ?? []), { col: o.startPosition.column, len: o.endPosition.column - o.startPosition.column, to: renames.get(from)! }]);
    }
  }
  const swapped = (l: number) => {
    let line = oldText[l - 1] ?? '';
    for (const u of [...(usesOnLine.get(l) ?? [])].sort((x, y) => y.col - x.col)) line = line.slice(0, u.col) + u.to + line.slice(u.col + u.len);
    return line;
  };
  const clean = (o: Node, n: Node) => !SHORTHAND.has(o.type) && words(swapped(startLine(o))).join(' ') === words(newText[startLine(n) - 1] ?? '').join(' ');
  // An import alias stands for what it imports: when the import itself changed
  // (`debounce as d` -> `throttle as t`), its uses call something else.
  for (const [from, { oldIds, newIds }] of [...accepted]) {
    if (oldIds.some((o, i) => /import|use_/.test(o.parent?.type ?? '') && isDeclarationName(o) && !clean(o, newIds[i]!))) accepted.delete(from);
  }
  // Renames that share a line are one operation, one span per name, so none of them loses its lines to another.
  const group = new Map<string, string>();
  const root = (k: string): string => (group.get(k) === k ? k : root(group.get(k)!));
  const lineOwner = new Map<number, string>();
  const kept = new Map<string, Array<[Node, Node]>>();
  // Trial RENAME_GUARDS: a function renamed whose body is mostly new (the old helper deleted, a different one called
  // instead) was replaced, not renamed: fewer than half the names in its body alike, renames applied.
  if (guards) {
    for (const [from, { oldIds, newIds }] of [...accepted]) {
      if (innerOnly.has(from)) continue;
      if (oldIds.some((o, i) => {
        if (!isDeclarationName(o) || !/function|method|constructor/.test(o.parent!.type)) return false;
        const ba = cfg.bodyOf(o.parent!);
        const bb = cfg.bodyOf(newIds[i]!.parent!);
        if (!ba || !bb) return false;
        const names = (n: Node) => leaves(n, cfg).tokens.filter((t) => /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(t));
        return dice(names(ba).map((t) => renames.get(t) ?? t), names(bb)) < 0.5;
      })) accepted.delete(from);
    }
  }
  // Trial RENAME_GUARDS: a use whose only other change is a negation (`hasRowID = !x` -> `isWithoutRowID = x`,
  // `.hasRowID` -> `.isWithoutRowID == false`) shows the name now means the opposite: no rename at all.
  if (guards) {
    for (const [from, { oldIds, newIds }] of [...accepted]) {
      if (oldIds.some((o, i) => negatedOnly(words(swapped(startLine(o))), words(newText[startLine(newIds[i]!) - 1] ?? '')))) accepted.delete(from);
    }
  }
  for (const [from, { oldIds, newIds }] of accepted) {
    const occ = oldIds.map((o, i) => [o, newIds[i]!] as [Node, Node]).filter(([o, n]) => clean(o, n));
    if (!occ.length) continue;
    kept.set(from, occ);
    group.set(from, from);
    for (const [o] of occ) {
      const other = lineOwner.get(startLine(o));
      if (other) group.set(root(from), root(other));
      else lineOwner.set(startLine(o), from);
    }
  }
  const groups = new Map<string, string[]>();
  for (const k of kept.keys()) groups.set(root(k), [...(groups.get(root(k)) ?? []), k]);
  for (const names of groups.values()) {
    const spans: SemanticDiffOperation['spans'] = [];
    const lines = { old: [] as Array<{ start: number; end: number; spanIndex: number }>, new: [] as Array<{ start: number; end: number; spanIndex: number }> };
    const seen = new Set<string>();
    for (const from of names) {
      const occ = kept.get(from)!;
      const linePairs: SemanticDiffLinePair[] = [];
      for (const [o, n] of occ) {
        const k = `${startLine(o)}:${startLine(n)}`;
        if (seen.has(k)) continue;
        seen.add(k);
        linePairs.push({ old: { start: startLine(o), end: startLine(o) }, new: { start: startLine(n), end: startLine(n) } });
      }
      const spanIndex = spans.push({ role: 'focus', relation: 'replaced', old: occ.map(([o]) => rangeOf(o)), new: occ.map(([, n]) => rangeOf(n)), linePairs }) - 1;
      for (const p of linePairs) {
        lines.old.push({ ...p.old, spanIndex });
        lines.new.push({ ...p.new, spanIndex });
      }
    }
    lines.old.sort((x, y) => x.start - y.start);
    lines.new.sort((x, y) => x.start - y.start);
    const keyword = cfg.id === 'python' && names.some((name) =>
      kept.get(name)!.some(([o, n]) => pythonKeywordParameter(o) || pythonKeywordParameter(n))
    );
    operations.push({ type: 'renamed', spans, lines, ...(keyword ? { reviewReason: 'pythonKeywordParameter' } : {}) });
  }

  // Formatting only: same tokens, same comments, different text.
  // A class or interface whose whole shape is unchanged (`interface P { a: string }` wrapped
  // onto lines) is reformatted as a whole; otherwise its changed members are reported.
  const whole = pairs.filter(([a, b]) => a.decl.members && !moved.has(a) && a.text !== b.text && a.seq === b.seq && !brokenTree(a.decl.node, cfg) && !brokenTree(b.decl.node, cfg) && invisibles(a.text) === invisibles(b.text)).map(([a]) => a.decl.node);
  const wordsChanged = new Set<number>();
  const insideWhole = (a: Entity) => whole.some((w) => w.id !== a.decl.node.id && w.startIndex <= a.decl.node.startIndex && a.decl.node.endIndex <= w.endIndex);
  for (const [a, b] of pairs) {
    if (moved.has(a) || a.text === b.text || insideWhole(a)) continue;
    // A comment that changed places changes what it describes: not formatting.
    if (a.seq !== b.seq) continue;
    // Invisible characters (zero-width space, line separators) can change how code
    // parses or reads, so a change involving them is never called formatting.
    if (invisibles(a.text) !== invisibles(b.text)) continue;
    // Code that does not parse has no reliable shape to compare.
    if (brokenTree(a.decl.node, cfg) || brokenTree(b.decl.node, cfg)) continue;
    // Rust macro arguments are raw tokens: spacing can be the macro's input (`stringify!`).
    if (macroArgs(a.decl.node) !== macroArgs(b.decl.node)) continue;
    if (a.decl.members && !whole.includes(a.decl.node)) continue; // report the changed members, not the whole class
    const rel = changedLines(a.text, b.text);
    // Formatting changes lines on both sides; a declaration that only grew or shrank
    // at its edge (a `;` attached from the next line) did not get reformatted.
    if (rel.old.start > rel.old.end || rel.new.start > rel.new.end) continue;
    const oldStart = startLine(a.decl.node) + rel.old.start - 1;
    const newStart = startLine(b.decl.node) + rel.new.start - 1;
    const pair: SemanticDiffLinePair = {
      old: { start: oldStart, end: startLine(a.decl.node) + rel.old.end - 1 },
      new: { start: newStart, end: startLine(b.decl.node) + rel.new.end - 1 },
    };
    // The words must be the same too, inside strings and docstrings: rewrapping a docstring is formatting, changing
    // its words is an edit (held4: Python docstrings with an escape sequence read only the escape as a token).
    if (declGapWords(a.decl) !== declGapWords(b.decl)) wordsChanged.add(operations.length);
    operations.push({
      type: 'reformatted',
      spans: [
        {
          role: 'root',
          relation: 'mapped',
          old: [range({ line: pair.old.start, character: 0 }, { line: pair.old.end + 1, character: 0 })],
          new: [range({ line: pair.new.start, character: 0 }, { line: pair.new.end + 1, character: 0 })],
          linePairs: [pair],
        },
      ],
      lines: { old: [{ ...pair.old, spanIndex: 0 }], new: [{ ...pair.new, spanIndex: 0 }] },
    });
  }

  const paired = pairs.map(([a]) => ({ start: docStart(a.decl.node, cfg), end: declEnd(a.decl) }));
  return { operations, folds, paired, wordsChanged, kept: keptInPlace };
}

const invisibles = (t: string) => (t.match(/[\u200b-\u200f\u2028\u2029\u2060\ufeff\u00ad]/g) ?? []).join('');

const macroArgs = (n: Node) => n.descendantsOfType('token_tree').map((t) => t?.text ?? '').join('\u0000');

/** The class, interface or type a field is declared in (null for anything else). */
function ownerTypeName(decl: Node): string | null {
  if (kindOf(decl) !== 'member') return null;
  for (let p = decl.parent; p; p = p.parent) {
    if (/^(class_declaration|abstract_class_declaration|interface_declaration|type_alias_declaration|class|struct_item|type_spec|class_definition)$/.test(p.type)) return p.childForFieldName('name')?.text ?? null;
    if (/^(object|statement_block|program|source_file|module)$/.test(p.type)) return null;
  }
  return null;
}

/** Whether a use of a field declared in `owner` is reached through that type. */
function reachedThrough(n: Node, owner: string, index: Map<string, Node[]>): boolean {
  const p = n.parent;
  if (!p) return true;
  // An object-literal key belongs to whatever type the literal has, which is unknown.
  if (p.type === 'pair' && p.childForFieldName('key')?.id === n.id) return false;
  if (kindOf(n) !== 'member' || p.namedChildren.at(-1)?.id !== n.id) return true;
  const obj = p.childForFieldName('object') ?? p.childForFieldName('operand') ?? p.childForFieldName('value') ?? p.namedChild(0);
  if (!obj || obj.type === 'this' || /^(this|self|base|super)$/.test(obj.text)) return true;
  if (obj.type !== 'identifier') return true; // a longer chain: unknown
  const decls = (index.get(obj.text) ?? []).filter(isDeclarationName);
  if (!decls.length) return false; // a global (`document`, `window`): not this type
  return decls.some((d) => {
    const t = d.parent?.childForFieldName('type');
    return !t || new RegExp(`\\b${owner}\\b`).test(t.text);
  });
}

/** What a name refers to: a variable or function (`binding`), a property or field reached through an object (`member`), or a type. */
function kindOf(n: Node): 'binding' | 'member' | 'type' {
  if (n.type === 'type_identifier') return 'type';
  if (SHORTHAND.has(n.type)) return 'binding';
  const p = n.parent;
  // A PHP property is declared as `$count` and used as `$this->count`.
  if (p?.type === 'variable_name' && p.parent?.type === 'property_element') return 'member';
  // Ruby `user.name` is a call of the method `name` on `user`.
  if (p?.type === 'call' && p.childForFieldName('receiver') && p.childForFieldName('method')?.id === n.id) return 'member';
  // `user.name`, `self.name`, `x.Name`, `obj->name`: the name after the dot.
  // Swift: `self.count` is the same name as a bare `count`; `other.count` is another object's member.
  if (p?.type === 'navigation_suffix') return p.parent?.childForFieldName('target')?.type === 'self_expression' ? 'binding' : 'member';
  // Kotlin's `this.count` is the property a bare `count` also names.
  if (p?.type === 'navigation_expression' && p.namedChild(0)?.type === 'this_expression' && p.namedChildren.length === 2 && p.namedChildren.at(-1)?.id === n.id) return 'binding';
  if (p && /^(member_expression|attribute|field_expression|selector_expression|field_access|member_access_expression|navigation_expression)$/.test(p.type) && p.namedChildren.length > 1 && p.namedChildren.at(-1)?.id === n.id) return 'member';
  if (/property_identifier|field_identifier/.test(n.type)) return 'member';
  return 'binding';
}

/** Identifiers that are both a variable and an object key. */
const SHORTHAND = new Set(['shorthand_property_identifier', 'shorthand_property_identifier_pattern', 'shorthand_field_identifier']);

/** A Python caller can use this parameter name unless it precedes / or belongs to *args or **kwargs. */
function pythonKeywordParameter(id: Node): boolean {
  let list = id.parent;
  // The binding starts the wrapper. Names in a type or default value are references.
  if (list && /^(typed_parameter|default_parameter|typed_default_parameter)$/.test(list.type) && list.startIndex === id.startIndex) list = list.parent;
  if (!list || (list.type !== 'parameters' && list.type !== 'lambda_parameters')) return false;
  return !list.namedChildren.some((n) => n?.type === 'positional_separator' && n.startIndex > id.startIndex);
}

/** The identifier is the name being declared (a variable, parameter, function, field, type...). */
const DECLARING_PARENT = /(declaration|declarator|definition|parameter|specifier|signature|_spec|_clause|_item|_variant|enum_assignment)$/;

/** The declared type next to a name, compared with this rename applied (a type can be the thing renamed). */
/**
 * Swift writes the type with no `type` field: a parameter's type is its second `name` child, and a
 * property's type is the `type_annotation` beside its pattern.
 */
function declaredType(id: Node): Node | null {
  const p = id.parent;
  if (!p || id.type !== 'simple_identifier') return null;
  if (p.type === 'parameter' || p.type === 'lambda_parameter') return p.childrenForFieldName('name').find((c) => c && c.id !== id.id && c.type !== 'simple_identifier') ?? null;
  if (p.type === 'pattern' && p.parent?.type === 'property_declaration') return p.parent.namedChildren.find((c) => c?.type === 'type_annotation') ?? null;
  return null;
}

/** Position of a parameter in its list (function, closure or block parameters), or null. */
function parameterIndex(id: Node): number | null {
  let q: Node | null = id;
  for (let depth = 0; q?.parent && depth < 4; depth++, q = q.parent) {
    const list = q.parent;
    if (/(^|_)parameters$|parameter_list|lambda_function_type_parameters|closure_parameters|block_parameters/.test(list.type)) {
      const items = list.namedChildren.filter((c): c is Node => !!c && !isComment(c) && c.type === q!.type);
      const i = items.findIndex((c) => c.id === q!.id);
      return i < 0 ? null : i;
    }
  }
  return null;
}

/** The class a declaration's value is built from (`= Foo(...)`, `= Foo.new(...)`), when it is one. */
function constructedType(id: Node, cfg: LanguageConfig): string | null {
  let d: Node | null = id.parent;
  for (let depth = 0; d && depth < 3 && !/property_declaration|variable_declaration|assignment|lexical_declaration|local_variable_declaration|field_declaration|variable_declarator/.test(d.type); depth++) d = d.parent;
  if (d?.type === 'variable_declaration' && d.parent?.type === 'property_declaration') d = d.parent; // Kotlin
  if (!d) return null;
  const value = d.childForFieldName('value') ?? d.childForFieldName('right') ?? d.namedChildren.filter((c): c is Node => !!c && !isComment(c)).at(-1) ?? null;
  if (!value || value.startIndex <= id.startIndex || !cfg.callTypes.has(value.type)) return null;
  let name = cfg.calleeOf(value);
  if (name === 'new') name = (value.childForFieldName('receiver') ?? null)?.text ?? null;
  return name && /^[A-Z]/.test(name) ? name : null;
}

function constructedTypeChanged(o: Node, n: Node, renames: Map<string, string>, cfg: LanguageConfig): boolean {
  const a = constructedType(o, cfg);
  const b = constructedType(n, cfg);
  return !!a && !!b && a !== b && renames.get(a) !== b;
}

/** The two lines differ only by a negation: `!` or `not` added or dropped, or `== false` / `!= true` appended. */
function negatedOnly(a: string[], b: string[]): boolean {
  if (a.join(' ') === b.join(' ')) return false;
  const count = (xs: string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());
  const ca = count(a);
  const cb = count(b);
  const diff: string[] = [];
  for (const k of new Set([...ca.keys(), ...cb.keys()])) for (let i = Math.abs((ca.get(k) ?? 0) - (cb.get(k) ?? 0)); i > 0; i--) diff.push(k);
  if (!diff.length || !diff.every((x) => /^(!|=|not|false|true)$/.test(x))) return false;
  const n = (re: RegExp) => diff.filter((x) => re.test(x)).length;
  // `!x` / `not x`, or a comparison appended (`== false`): never a default value (`flag: Boolean = false`).
  return n(/^(!|not)$/) > 0 || (n(/^=$/) === 2 && n(/^(false|true)$/) === 1);
}

function declaredTypeChanged(o: Node, n: Node, from: string, to: string): boolean {
  // Kotlin writes the type after the name with no field: `val x: Int`, `(by: Double)`.
  const typeOf = (d: Node | null) => d?.childForFieldName('type') ?? (d && /^(variable_declaration|parameter|class_parameter)$/.test(d.type) ? d.namedChildren.find((c) => !!c && /^(user_type|nullable_type|function_type|parenthesized_type|not_nullable_type)$/.test(c.type)) : null) ?? null;
  const ta = declaredType(o) ?? typeOf(o.parent);
  const tb = declaredType(n) ?? typeOf(n.parent);
  if (!ta && !tb) return false;
  if (!ta || !tb) return true;
  const swap = (t: string) => t.replace(/\w+/g, (w) => (w === from ? to : w)).replace(/\s+/g, '');
  return swap(ta.text) !== tb.text.replace(/\s+/g, '');
}

function isDeclarationName(id: Node): boolean {
  const p = id.parent;
  // Only declaring constructs: a qualified reference such as `Anthropic.X` or
  // `user.email` also has a `name` field, but declares nothing.
  if (!p) return false;
  // Python: plain parameters sit directly in the list; `x = ...` declares x.
  if (p.type === 'parameters' || p.type === 'lambda_parameters') return true;
  if (p.type === 'typed_parameter') return p.namedChild(0)?.startIndex === id.startIndex;
  if (p.type === 'assignment') return p.childForFieldName('left')?.startIndex === id.startIndex;
  // Go: `x := ...` and `for k, v := range` declare through their left-hand list.
  if (p.type === 'expression_list' && (p.parent?.type === 'short_var_declaration' || p.parent?.type === 'range_clause')) return p.parent.childForFieldName('left')?.startIndex === p.startIndex;
  // Swift binds names through `bound_identifier` (`if let x`, `guard let x`, `catch let e`, `let x = ...`),
  // bare names in tuple patterns (`for (i, c) in ...`), and enum cases. In `case .some(let z)` the case
  // name `some` declares nothing.
  if (id.type === 'simple_identifier') {
    if (p.childrenForFieldName('bound_identifier').some((c) => c?.id === id.id)) return true;
    if (p.type === 'pattern') return p.namedChildCount === 1 && p.childCount === 1;
    if (p.type === 'enum_entry') return p.childrenForFieldName('name').some((c) => c?.id === id.id);
  }
  // Names bound by patterns (`Some(byte) =>`, `let (a, b)`, `[x, y] = ...`) and
  // closure parameters (`|a, b|`). In `{ key: value }` patterns only the value is bound.
  if (/pattern$/.test(p.type) || p.type === 'closure_parameters') {
    const bound = p.childForFieldName('value') ?? p.childForFieldName('pattern');
    return !bound || bound.startIndex === id.startIndex;
  }
  // Java lambda parameters without types (`(key, value) -> ...`) and Python's
  // `except E as exc` / `with f() as x` targets.
  if (p.type === 'inferred_parameters' || p.type === 'as_pattern_target') return true;
  // TypeScript enum members without a value: `enum E { A, B }`.
  if (p.type === 'enum_body') return true;
  // PHP: `$x` is a `variable_name` holding the name. It is declared by a parameter, a property, an
  // assignment (also `[$a, $b] = ...`), a `static` or `global` line, a closure's `use (...)`, a catch
  // clause or a foreach target.
  if (p.type === 'variable_name') {
    const q = p.parent;
    if (!q) return false;
    if (q.type === 'assignment_expression' || q.type === 'reference_assignment_expression') return q.childForFieldName('left')?.id === p.id;
    if (/parameter$|^property_element$|^static_variable_declaration$/.test(q.type)) return q.childForFieldName('name')?.id === p.id;
    if (q.type === 'global_declaration' || q.type === 'anonymous_function_use_clause') return true;
    if (q.type === 'catch_clause') return q.childForFieldName('name')?.id === p.id;
    if (q.type === 'list_literal') return true;
    if (q.type === 'foreach_statement' || (q.type === 'pair' && q.parent?.type === 'foreach_statement')) return q.namedChildren[0]?.id !== p.id || q.type === 'pair';
    return false;
  }
  if (p.type === 'const_element' || p.type === 'enum_case') return p.namedChildren.find((c) => c?.type === 'name')?.id === id.id;
  // Ruby: parameter lists, `a, b = ...`, `x ||= ...`, `for x in`, `rescue => e`, and a method's, class's or module's name.
  if (/^(method_parameters|block_parameters|left_assignment_list|destructured_left_assignment|destructured_parameter|exception_variable)$/.test(p.type)) return true;
  if (p.type === 'operator_assignment') return p.childForFieldName('left')?.id === id.id;
  if (p.type === 'for') return p.childForFieldName('pattern')?.id === id.id;
  if (p.type === 'method' || p.type === 'singleton_method' || (id.type === 'constant' && (p.type === 'class' || p.type === 'module'))) return p.childForFieldName('name')?.id === id.id;
  // Kotlin names its declarations by position, not by field: `val x`, `(a: Int)`, `class P(val x: Int)`,
  // `enum class E { A }`, `catch (e: E)`, `<T>`, `import a.B as C` (the alias); `typealias S = ...` uses `type`.
  if (/^(variable_declaration|parameter|class_parameter|enum_entry|catch_block|type_parameter)$/.test(p.type) && !p.childForFieldName('name')) return p.namedChildren.find((c) => c?.type === 'identifier')?.id === id.id;
  if (p.type === 'import') return p.namedChildren.some((c) => c?.type === 'qualified_identifier') && p.namedChildren.find((c) => c?.type === 'identifier')?.id === id.id;
  if (p.type === 'type_alias') return p.childForFieldName('type')?.id === id.id;
  if (!DECLARING_PARENT.test(p.type)) return false;
  // `import { A }` -> `import { B }` brings in a different thing; only a local
  // alias (`import { A as b }`) is a name this file owns.
  if (p.type === 'import_specifier') {
    const alias = p.childForFieldName('alias');
    return !!alias && alias.startIndex === id.startIndex;
  }
  // Every name, not just the first: Go declares several at once (`dirs, names []string`).
  for (const field of ['name', 'pattern']) {
    for (const n of p.childrenForFieldName(field)) if (n && n.startIndex === id.startIndex && n.endIndex === id.endIndex) return true;
  }
  return false;
}

/** First line of the comments directly above a declaration (no blank line between), else its own first line. */
function docStart(n: Node, cfg: LanguageConfig): number {
  let line = startLine(n);
  // Rust line comments end at the start of the next line, so compare start lines.
  for (let c = n.previousSibling; c && cfg.attachedTypes.has(c.type) && commentEnd(c) === line - 1; c = c.previousSibling) line = startLine(c);
  return line;
}

/** Last line a node really covers (a node ending in a newline ends on the line before). */
const commentEnd = (c: Node) => (c.endPosition.column === 0 && c.endPosition.row > c.startPosition.row ? c.endPosition.row : c.endPosition.row + 1);

function docText(n: Node, from: number, cfg: LanguageConfig): string {
  const out: string[] = [];
  for (let c = n.previousSibling; c && cfg.attachedTypes.has(c.type) && startLine(c) >= from; c = c.previousSibling) out.push(c.text.trim());
  return out.join('\n');
}

/** Every identifier in the tree, by name. */
function identifierIndex(root: Node, cfg: LanguageConfig): Map<string, Node[]> {
  const out = new Map<string, Node[]>();
  const stack: Node[] = [root];
  while (stack.length) {
    const x = stack.pop()!;
    if (x.childCount === 0) {
      if (cfg.identifierTypes.has(x.type) && !cfg.notAName?.(x)) {
        const list = out.get(x.text);
        if (list) list.push(x);
        else out.set(x.text, [x]);
      }
      continue;
    }
    for (let i = x.childCount - 1; i >= 0; i--) {
      const c = x.child(i);
      if (c) stack.push(c);
    }
  }
  // Source order, as the recursive walk gave.
  for (const list of out.values()) list.sort((a, b) => a.startIndex - b.startIndex);
  return out;
}
