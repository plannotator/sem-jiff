# Changelog

## 0.2.6

A function moved and renamed is reported as the move again when it is exactly as long as the declarations it passed.
0.2.4 made the line diff follow the structure pass's choice of what stayed in place; on an exact tie of lines that
choice could keep the renamed pair in place, so `def alpha` moved below `beta` and `gamma` and renamed `first` came
back as `beta` and `gamma` moved plus a one-line edit, and the rename was lost.

- On a tie of lines, declarations under their own names stay in place and the renamed one is the move (rule
  `RENAME_LOSES_TIES`). Only exact ties that involve a renamed pair change.
- On the comparison set (3,953 changes, `harness/compare/`) 4 changes differ from 0.2.5, all such ties; lines left to
  read go from 400 to 399, and every other row is unchanged.

## 0.2.5

Second-opinion links draw as a band, and say who made them.

- An extract or inline that only the second opinion accepted, with no statement of the helper pairing a lost one,
  had an empty side on its moved span, so a viewer could draw only thin connectors to the call. Its moved span now
  covers the block of code the caller lost, with one block line pair to the helper's body. Statements edited in
  place stay out of the block; they keep their own edit. The lost lines are the extract's, not plain deletions.
- Every `extractedFunction` and `inlinedFunction` operation carries `decidedBy`: `'rules'`, `'learned'` or
  `'secondOpinion'`, so a viewer can show a model's link apart from the engine's. Additive: no other field changes.

## 0.2.4

A line is never claimed by two operations. Since 0.2.0, an operation that lost a line to an earlier one kept that line
in its spans and line pairs, so a viewer that lays out pairs drew it twice: moved lines vanished, a new function was
shown as an edit of an old one, and the viewer's connector code threw
(`old lines … of a connector are not next to each other`). On the comparison set (3,953 changes, `harness/compare/`)
280 changes had a line claimed twice in 0.2.3; in 0.2.4 none do, except two extracts of one helper from two callers,
which share the helper's lines by design.

- A plain edit that lost a line to an earlier operation is dropped; its other lines show as plain added or deleted
  lines (rule `EDIT_WHOLE`).
- A line-for-line pair (a move, a reformat) is cut down to the lines its operation still owns; an operation whose
  pairs still reach another operation's line is dropped, its lines shown as plain changes (rule `PAIRS_OWNED`).
- The line diff keeps in place exactly the declarations the move detection kept, renamed ones included, so a move
  never claims lines the patch shows as unchanged, and an unchanged function next to a renamed one is not shown as
  deleted and re-added (rule `ANCHOR_KEPT`).
- `test/validate.ts` now checks every result for a line pair reaching another operation's line, and
  `test/overlap.test.ts` keeps the four files that showed the problem.

On the comparison set 0.2.4 gives 0.2.3's result on every number: lines explained and kept are the same in every
change, and the changed lines differ in 5 changes only, by placement, not count.

## 0.2.3

Back to 0.2.0's labels. 0.2.1 and 0.2.2 held back labels whose measured wrong rate could be above our 1-in-50 bar
(Swift, Ruby and Kotlin moves, renames, extracts and inlines; moved-with-edits in every language). Their lines
showed as plain edits, and those versions saved less reading than 0.2.0: on the comparison set (3,953 changes,
`harness/compare/`), known refactors went from 97% of lines saved to 90%, Ruby refactors from 83% to 13%, and
everyday commits from 4% to 3%.

- The hold-backs are now as in 0.2.0: moved-with-edits in Swift, Ruby and Kotlin, nothing else. On the comparison
  set 0.2.3 gives exactly 0.2.0's result on every case (lines changed, explained and kept), so every number in
  its report is 0.2.0's, with an injected one-line edit still shown in 99.9% of changes.
- Kept from 0.2.1 and 0.2.2: `symbol` on each operation, and `reformatted` needing the same words (`REFORMAT_WORDS`,
  the Python docstring fix).
- The wrong rates measured for the labels shown again are in the 0.2.1 and 0.2.2 notes below. They come back
  under the bar in a later version, not by hiding them.

## 0.2.2 (trust release)

Two safety fixes from the held4 blind set (110 projects, 11 languages). Both only take claims away.

- `reformatted` now needs the same words, inside strings and docstrings too. A Python string holding an escape
  sequence (`\\_`, `\n`) parses as the escape alone, so the words around it were never compared: reworded
  docstrings, deleted `.. versionadded::` notes and renamed doctest variables were called formatting (58 of 150
  sampled Python claims wrong). Rewrapping keeps the claim; changing a word makes the lines plain edits. Rule
  `REFORMAT_WORDS`.
- Moved-with-edits is held back in every language: about 1 in 3 sampled claims paired two different functions or
  blocks (Go about 8%, Kotlin about 63%). Its lines show as plain edits.

Also in the code, switched off: eleven trial rules (`SEMANTIC_TRY_*`) that were scored on the same blind set and did
not pass. They change nothing unless switched on.

Packaging: published to npm again (0.2.1 was not published; this version includes its changes). The declarations
for `.` no longer import web-tree-sitter's types through the `symbol` types (now in `dist/symbol-types.d.ts`), so a
consumer with `skipLibCheck` off again needs no `@types/emscripten`.

## 0.2.1

Held back in Swift, Ruby and Kotlin: claims whose wrong rate, measured on a fresh blind set, could be above our
1-in-50 bar. Their lines show as plain edits. The set: 30 projects never used before (10 per language), every claim
labelled blind by two raters and a third where they disagreed; the bar is the one-sided 95% upper bound on the wrong
rate, at most 2%.

| Language | Held back (wrong in n, 95% upper bound) | Still claimed |
|---|---|---|
| Swift | moved 4 in 131 (6.9%), renamed 3 in 149 (5.1%), extract/inline 6 in 142 (8.2%) | reformatted (0 in 150) |
| Ruby | moved 2 in 96 (6.4%), renamed 2 in 146 (4.3%), extract/inline 2 in 145 (4.3%) | reformatted (0 in 150) |
| Kotlin | renamed 2 in 143 (4.3%), extract/inline 4 in 142 (6.3%) | moved (0 in 138, under 2.2%), reformatted (0 in 150) |

Moved-with-edits stays held back in all three (wrong 30 in 125, 7 in 50, 69 in 131). No second opinion is asked
about an extract or inline a language holds back. 0.3 brings these back once each is measured under the bar.
The other eight languages are unchanged.

- Each operation can carry an optional `symbol: { name, kind, oldName?, container? }`: the declaration it is about
  (docs/symbols.md). Additive: no other field changes, and it is left out when the engine is unsure.
- Docs: `copyWasm` in the README; the `sem-jiff-copy-wasm` bin needs Node 24 or later, or Bun; vendoring the source
  tree needs the devDependencies (PACKAGING.md).

## 0.2.0 (2026-11-15)

The engine Plannotator's code review runs, now as one package. Languages, and the claims each holds back in this version
(their lines show as plain edits):

- TypeScript and TSX: none held back.
- JavaScript (read with the TSX grammar): none held back.
- Python: none held back.
- Go: none held back.
- Rust: none held back.
- Java: none held back. A method moved into another class, or into or out of a nested class, is now an edit, not a move (the decided rule; the class a line sits in is its context). Sorted imports still show as moves, not a reorder.
- C#: none held back. A move into another class or namespace, or into or out of a nested class, is now an edit; the parts of a partial class share one member scope, so a member moved between them is moved; `Foo` and `Foo<T>` are different classes. Of two swapped members the unchanged one is often named as the move.
- PHP (tree-sitter-php 0.24.2): none held back.
- Ruby (tree-sitter-ruby 0.23.1): holds back moved-with-edits.
- Kotlin (tree-sitter-kotlin 1.1.0, vendored release wasm): holds back moved-with-edits.
- Swift (tree-sitter-swift 0.7.3, vendored release wasm): holds back moved-with-edits.

Java and C# context fix, measured on their existing sets (13 projects, 9,962 files; these sets have been seen, so this is
practice): moved-with-edits claims 71 -> 60, moved 81, renamed 32 and reformatted 495 unchanged. The 11 claims removed
were all judged wrong by a blind strict audit; no claim judged correct was lost and none was added. The 4 Java/C# trap
cases that failed on false claims now pass. These sets are spent: a fresh held-out measurement for Java and C# is owed.

Packaging:
- Entry points `.`, `./summary`, `./opinions`, `./candidate`, `./languages` and `./grammars`, built JavaScript with declarations.
- Every grammar and web-tree-sitter's runtime prebuilt in `wasm/` (`./wasm/*`), with `wasm/SHA256SUMS`.
- `src/opinions.ts`, `src/candidate.ts` and `src/grammars.ts` shipped as source for hosts that vendor them (none imports anything).
- Runtime dependencies are web-tree-sitter, diff and @vscode/diff; the grammar packages are build-time only.
- Second-opinion answers are kept and reported (`secondOpinion` on the result, `jevAnswers`/`clefAnswers`, `rejectedCandidates`).
- A Vite build of a page that imports the engine keeps the wasm files out of its output; the pack test builds a small
  Vite consumer and checks that.
- `SEM_DIFF_GRAMMARS`, `SEM_DIFF_GRAMMAR_FILES` and `SEM_DIFF_WASM_FILES` keep their exact file names as types, and
  `SemDiffWasmFile` names one of them.
- `copyWasm(destDir)` (`./copy-wasm`) and the `sem-jiff-copy-wasm` bin copy the wasm files out of the installed package,
  checking each against `wasm/SHA256SUMS`.
