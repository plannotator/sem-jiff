// "Show me only the real edits": splits a file's operations into what a reviewer has to
// read and what they can skim, with counts for a header such as "1 edit, 4 skimmable".
import type { SemanticDiffOperationType } from './pierre-types.ts';
import type { SemDiffOperation } from './symbol-types.ts';

/** Kinds of change that alter what the code does (or may): always shown. */
export const READ_KINDS: readonly SemanticDiffOperationType[] = ['edited', 'added', 'deleted', 'movedWithEdit'];
/** Candidates for collapsing unless the operation has a reviewReason. */
export const SKIM_KINDS: readonly SemanticDiffOperationType[] = ['moved', 'renamed', 'reordered', 'reformatted', 'extractedFunction', 'inlinedFunction'];

export interface ReviewSummary {
  /** Operations to read, in the engine's order. */
  read: SemDiffOperation[];
  /** Operations that can be collapsed to one row each. */
  skim: SemDiffOperation[];
  /** How many operations of each kind. */
  counts: Partial<Record<SemanticDiffOperationType, number>>;
  /** Changed lines (old side + new side) owned by each group. */
  lines: { read: number; skim: number };
}

const lineCount = (op: SemDiffOperation): number =>
  [...op.lines.old, ...op.lines.new].reduce((n, r) => n + (r.end - r.start + 1), 0);

export function reviewSummary(operations: SemDiffOperation[]): ReviewSummary {
  const out: ReviewSummary = { read: [], skim: [], counts: {}, lines: { read: 0, skim: 0 } };
  for (const op of operations) {
    out.counts[op.type] = (out.counts[op.type] ?? 0) + 1;
    const group = !op.reviewReason && SKIM_KINDS.includes(op.type) ? 'skim' : 'read';
    out[group].push(op);
    out.lines[group] += lineCount(op);
  }
  return out;
}
