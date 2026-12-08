// Found in review, 2026-12-08 (made-up file): a Python function moved below two others and renamed (`alpha` -> `first`) came back as
// `beta` and `gamma` moved up plus a one-line edit, losing the move: 4 lines against 2 + 2 is a tie, and the renamed
// pair won it. Rule RENAME_LOSES_TIES: on a tie of lines, pairs under their own names stay; the renamed one moved.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { semanticDiffFile } from '../src/index.ts';
import { switchRulesOff } from '../src/runtime.ts';
import { brokenRules } from './validate.ts';

const lines = (...l: string[]) => l.join('\n') + '\n';
const py = (name: string) => [`def ${name}(items):`, '    total = len(items)', '    log(total)', '    return total + 1'];
const others = ['def beta():', '    return 1', '', '', 'def gamma():', '    return 2'];
const before = lines(...py('alpha'), '', '', ...others);
const after = lines(...others, '', '', ...py('first'));

async function ops(off: string[] = []) {
  switchRulesOff(off);
  try {
    const r = await semanticDiffFile('python', before, after, 'a.py');
    assert.deepEqual(brokenRules(before, after, r), []);
    return r.semanticOperations.map((o) => `${o.type} ${o.lines.old.map((l) => `${l.start}-${l.end}`).join(',')} -> ${o.lines.new.map((l) => `${l.start}-${l.end}`).join(',')}`);
  } finally {
    switchRulesOff([]);
  }
}

test('python: a function moved down and renamed, tied in lines with the two it passed, is the move', async () => {
  assert.deepEqual(await ops(), ['movedWithEdit 1-4 -> 9-12']);
});

test('python: with the rule off, the renamed pair wins the tie (as in 0.2.4 and 0.2.5)', async () => {
  const off = await ops(['RENAME_LOSES_TIES']);
  assert.ok(off.includes('edited 1-1 -> 9-9'), off.join('\n'));
});
