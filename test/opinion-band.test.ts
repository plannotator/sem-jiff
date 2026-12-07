// Found in review, 2026-12-05 (made-up file): an extract accepted only by the second opinion had no old side,
// so the viewer drew hairlines instead of a band from the lost lines to the helper, and nothing told the review
// a model had linked it. Now: the body span runs over the block the caller lost (statements edited in place
// stay out), and every extract or inline says who decided it (`decidedBy`).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configure, semanticDiffFile } from '../src/index.ts';
import { brokenRules } from './validate.ts';

const before = `export interface Stay { arrive: Date; leave: Date; boat: string }

export function stayLabel(stay: Stay): string {
  const name = stay.boat.trim();
  const ms = stay.leave.getTime() - stay.arrive.getTime();
  const nights = Math.max(0, Math.round(ms / 86400000));
  return \`\${name}: \${nights} night\${nights === 1 ? '' : 's'}\`;
}
`;
// Reworded on the way out: no statement of the helper pairs with a lost one, even loosely.
const after = `export interface Stay { arrive: Date; leave: Date; boat: string }

export function stayLabel(stay: Stay): string {
  const name = stay.boat.trim();
  const n = nightsBetween(stay.arrive, stay.leave);
  return \`\${name}: \${n} night\${n === 1 ? '' : 's'}\`;
}

function nightsBetween(from: Date, to: Date): number {
  const DAY = 24 * 60 * 60 * 1000;
  return Math.max(0, Math.floor((to.valueOf() - from.valueOf()) / DAY));
}
`;

async function diff(yes: boolean) {
  configure({ secondOpinion: yes ? () => true : undefined });
  try {
    return await semanticDiffFile('typescript', before, after, 'calendar.ts');
  } finally {
    configure({ secondOpinion: undefined });
  }
}

test('without a second opinion the rules reject it: no extract', async () => {
  const r = await diff(false);
  assert.ok(!r.semanticOperations.some((o) => o.type === 'extractedFunction'));
});

test('a second-opinion extract spans the lost block, old 5-6 to the helper body 10-11', async () => {
  const r = await diff(true);
  assert.deepEqual(brokenRules(before, after, r), []);
  const ex = r.semanticOperations.find((o) => o.type === 'extractedFunction');
  assert.ok(ex, r.semanticOperations.map((o) => o.type).join(','));
  assert.equal(ex.decidedBy, 'secondOpinion');
  const body = ex.spans.find((s) => s.role === 'body')!;
  assert.equal(body.old?.length, 1);
  assert.ok('linePairs' in body);
  assert.deepEqual(body.linePairs, [{ old: { start: 5, end: 6 }, new: { start: 10, end: 11 } }]);
  // The return line was edited in place: it stays its own edit, not part of the moved block.
  assert.ok(r.semanticOperations.some((o) => o.type === 'edited' && o.lines.old.some((l) => l.start === 7)));
  // The lost lines are the extract's now, not plain deletions.
  assert.ok(!r.semanticOperations.some((o) => o.type === 'deleted'));
});

test('an extract the rules accept says so', async () => {
  const kept = after.replace(
    /function nightsBetween[\s\S]*$/,
    `function nightsBetween(stay: Stay): number {\n  const ms = stay.leave.getTime() - stay.arrive.getTime();\n  return Math.max(0, Math.round(ms / 86400000));\n}\n`
  ).replace('nightsBetween(stay.arrive, stay.leave)', 'nightsBetween(stay)');
  configure({ secondOpinion: undefined });
  const r = await semanticDiffFile('typescript', before, kept, 'calendar.ts');
  const ex = r.semanticOperations.find((o) => o.type === 'extractedFunction');
  assert.ok(ex, r.semanticOperations.map((o) => o.type).join(','));
  assert.equal(ex.decidedBy, 'rules');
});
