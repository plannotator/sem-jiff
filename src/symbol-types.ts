// The `symbol` types on an operation (docs/symbols.md). Kept apart from src/symbols.ts so the package's
// declarations for `.` do not import web-tree-sitter's types: a consumer then needs no @types/emscripten.
import type { SemanticDiffOperation } from './pierre-types.ts';

export type SymbolKind =
  | 'function' | 'method' | 'constructor' | 'class' | 'interface' | 'enum' | 'struct'
  | 'property' | 'field' | 'variable' | 'type' | 'module' | 'namespace' | 'import' | 'other';

export interface OperationSymbol {
  /** The declaration's own name as written, without class, receiver or namespace: "greet", not "Greeter.greet". */
  name: string;
  kind: SymbolKind;
  /** renamed only: the name before (`name` is the name after). */
  oldName?: string;
  /**
   * The enclosing declarations, outermost first, joined with "." ("Greeter", "User.Companion"). For a Kotlin
   * extension function or property it is the receiver type; inside a Swift extension, the extended type.
   */
  container?: string;
}

/**
 * Who accepted an extract or inline: the engine's own rules, the learned check, or a second opinion
 * (a decision model). Set on extractedFunction and inlinedFunction operations only.
 */
export type DecidedBy = 'rules' | 'learned' | 'secondOpinion';

/** Pierre's operation with optional context for the reviewer. */
export type SemDiffOperation = SemanticDiffOperation & {
  symbol?: OperationSymbol;
  decidedBy?: DecidedBy;
  /** Why reviewSummary keeps a normally skimmable operation in the read group. */
  reviewReason?: 'pythonKeywordParameter' | 'pythonDefinitionOrder';
};
