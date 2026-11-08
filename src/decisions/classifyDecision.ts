/**
 * Canonical decision register normalization.
 *
 * The system uses five decision vocabularies across its execution layers:
 * - Validators: PASS / WARN / FAIL
 * - Executors:  COMPLETE / PARTIAL / FAILED
 * - Explorers:  EXPLORED (always positive — discovery, not gating)
 * - Workflows:  SHIP / HOLD / BLOCK
 * - Phases:     passed / warned / blocked / skipped / aborted
 *
 * Additionally, cognitive lens agents (analysts, forecasters, explorers) define
 * custom vocabularies in their ADL definitions (e.g. HARMONIOUS/DISORDERED,
 * CLEAR/BEWITCHED). These are resolved dynamically from the definition's
 * `decisions.vocabulary` or `completion.vocabulary` fields via `DecisionVocabularyMap`.
 *
 * Priority: pre-resolved category > vocabulary map > hardcoded core vocabularies > neutral.
 *
 * `invalid` (ADL S2b spec v0.3.16, OQ-47a–c, Alex 2026-11-07) is not a pole. It
 * is what a run reports when one of its own `run` auto-fails (a check on the
 * run's output or inputs, not on the target) cannot be corrected: the run could
 * not judge, so it states no verdict on the target. It has exactly one string,
 * `INVALID`, in the core register, never in an agent vocabulary, because the
 * tracker classifies a saved decision by its string alone (ops-uluops-api
 * `services/run/mutations.ts`, OQ-2): a per-agent token would read neutral
 * there. Gates treat it as fail-closed; mapping it to `negative` instead was
 * rejected because a scored negative only caps a phase at `warned` and would
 * record a run fault as a verdict on the target.
 *
 * Lives in @uluops/sdk-core (moved from @uluops/core 2026-07-22, OQ-1b of the
 * save-run-decision-semantics spec): the module is pure and dependency-free,
 * and consumers like ops-uluops-api need the register without @uluops/core's
 * AI-SDK dependency stack. @uluops/core re-exports it unchanged.
 */

export type DecisionCategory = 'positive' | 'negative' | 'conditional' | 'neutral' | 'invalid';

/**
 * Maps decision strings to categories. Built from agent definition vocabularies
 * so that custom decision values (HARMONIOUS, BEWITCHED, etc.) are classified
 * without hardcoding every agent's vocabulary into this module.
 */
export type DecisionVocabularyMap = ReadonlyMap<string, DecisionCategory>;

/**
 * Classify a decision string into a canonical category.
 *
 * @param decision - The raw decision string from an agent result
 * @param vocabularyMap - Optional map built from the agent definition's vocabulary.
 *   When provided, checked before the hardcoded core vocabularies.
 * @returns The canonical category: `'positive'`, `'negative'`, `'conditional'`, `'invalid'`, or `'neutral'`.
 * @example
 * ```typescript
 * classifyDecision('PASS');        // 'positive'
 * classifyDecision('FAIL');        // 'negative'
 * classifyDecision('WARN');        // 'conditional'
 * classifyDecision('INVALID');     // 'invalid' — the run could not judge (OQ-47)
 *
 * // Custom agent vocabulary:
 * const vocab = buildVocabularyMap(agentDefinition);
 * classifyDecision('BEWITCHED', vocab); // 'negative'
 * ```
 */
export function classifyDecision(
  decision: string | undefined,
  vocabularyMap?: DecisionVocabularyMap,
): DecisionCategory {
  if (!decision) return 'neutral';

  // Dynamic vocabulary from agent definition takes precedence
  if (vocabularyMap) {
    const mapped = vocabularyMap.get(decision);
    if (mapped) return mapped;
  }

  // Core execution layer vocabularies (hardcoded — these are stable)
  // PARTIAL is 'conditional' (not negative) — partial completion is progress,
  // not failure. Downstream consumers can gate on decisionCategory if needed.
  switch (decision) {
    // APPROVED/PROCEED/BLOCKED added 2026-07-22 (issue 44a7a67c): genuine
    // validator gate verdicts in the corpus (pre-implementation-architect
    // emits APPROVED/PROCEED; gate agents emit BLOCKED). Previously neutral,
    // which desynced from ops-api's interim gate register (save-run-decision-
    // semantics spec v0.2.1, OQ-6a) and read real gate verdicts as non-gating.
    case 'PASS': case 'SHIP': case 'COMPLETE': case 'EXPLORED':
    case 'APPROVED': case 'PROCEED': return 'positive';
    case 'FAIL': case 'FAILED': case 'BLOCK': case 'BLOCKED': return 'negative';
    case 'WARN': case 'HOLD': case 'PARTIAL': return 'conditional';
    // INVALID added 2026-11-07 (OQ-47a): the one reserved run-invalid string.
    case 'INVALID': return 'invalid';
    default: return 'neutral';
  }
}

/**
 * Resolve the canonical category for any execution result.
 *
 * Priority (mirrors the module contract above): the result's pre-resolved
 * `decisionCategory` — stamped by AgentExecutor from the definition's vocabulary
 * and propagated through the wrap/aggregate sites — wins over re-classification,
 * because only the producing executor had the definition's vocabulary in hand.
 * Absent that, falls back to {@link classifyDecision} over the raw string
 * (core vocabularies only). This is the aggregation-safe way to gate: literal
 * comparisons like `decision !== 'FAIL'` silently pass custom-vocabulary
 * negatives (EXPOSED, BEWITCHED, remapped BLOCK).
 *
 * @param result - Any result carrying `decision` and optionally `decisionCategory`;
 *   `undefined` (e.g. a thrown-error stage with no result) resolves to `'neutral'`.
 * @param onUnclassified - Called when a NON-EMPTY decision from an unstamped
 *   result resolves `'neutral'` — the mixed-version blind spot (issue 3e74bc69):
 *   a custom-vocabulary negative from a 0.29.x/hand-built producer is unknowable
 *   at the consuming gate and silently non-gates. Gate boundaries pass a logger
 *   warn here so the silence is at least loud; in-process 0.32.0+ producers
 *   always stamp, so this firing means a foreign or downlevel result crossed
 *   into a gate.
 * @example
 * ```typescript
 * resolveDecisionCategory({ decision: 'EXPOSED', decisionCategory: 'negative' }); // 'negative' — stamped category wins
 * resolveDecisionCategory({ decision: 'FAIL' });      // 'negative' — classifyDecision fallback (core register)
 * resolveDecisionCategory({ decision: 'BEWITCHED' }); // 'neutral' — unstamped custom vocabulary is unknowable here
 * resolveDecisionCategory(undefined);                 // 'neutral' — thrown-error stage with no result
 * ```
 */
export function resolveDecisionCategory(
  result: { decision?: string; decisionCategory?: DecisionCategory } | undefined,
  onUnclassified?: (decision: string) => void,
): DecisionCategory {
  if (!result) return 'neutral';
  if (result.decisionCategory) return result.decisionCategory;
  const category = classifyDecision(result.decision);
  if (category === 'neutral' && result.decision) onUnclassified?.(result.decision);
  return category;
}

/**
 * Build a DecisionVocabularyMap from an agent definition's vocabulary fields.
 * Handles both validator (decisions.vocabulary) and executor (completion.vocabulary) shapes.
 *
 * @param definition - Partial agent definition carrying either (or both) vocabulary
 *   sections. Validator terms map positive/negative/conditional; executor terms map
 *   complete→positive, failed→negative, partial→conditional.
 * @returns A {@link DecisionVocabularyMap} from decision string to category, or
 *   `undefined` if neither section is present or populated. Pass it as the second
 *   argument to {@link classifyDecision}.
 * @example
 * ```typescript
 * const vocab = buildVocabularyMap(agentDefinition.agent);
 * classifyDecision('HARMONIOUS', vocab); // resolves via the agent's custom vocabulary
 * ```
 */
/**
 * Core-register decision strings that vocabulary maps may not remap.
 *
 * classifyDecision checks the vocabulary map before the core register, so
 * without this guard a definition could declare e.g.
 * `decisions.vocabulary.positive: "FAIL"` and have a literal FAIL classify —
 * and be stamped, and propagate — as positive through every downstream gate
 * (CWE-345; security-analyst F-1, ship cycle 0.30.0). The vocabulary mechanism
 * exists to classify CUSTOM decision words (HARMONIOUS, BEWITCHED), never to
 * reassign the stable core register. Entries targeting these strings are
 * ignored; the core register then classifies them correctly, and definitions
 * that redundantly declare an agreeing mapping (positive: 'PASS') lose nothing.
 */
const CORE_REGISTER_DECISIONS: ReadonlySet<string> = new Set([
  'PASS', 'SHIP', 'COMPLETE', 'EXPLORED', 'APPROVED', 'PROCEED',
  'FAIL', 'FAILED', 'BLOCK', 'BLOCKED',
  'WARN', 'HOLD', 'PARTIAL',
  // OQ-47a: no vocabulary may claim the run-invalid string, in any slot.
  'INVALID',
]);

export function buildVocabularyMap(definition: {
  decisions?: { vocabulary?: { positive?: string; negative?: string; conditional?: string | null } };
  completion?: { vocabulary?: { complete?: string; partial?: string; failed?: string } };
}): DecisionVocabularyMap | undefined {
  const map = new Map<string, DecisionCategory>();
  const set = (term: string | null | undefined, category: DecisionCategory) => {
    if (term && !CORE_REGISTER_DECISIONS.has(term)) map.set(term, category);
  };

  // Validator vocabulary: positive/negative/conditional
  const dv = definition.decisions?.vocabulary;
  if (dv) {
    set(dv.positive, 'positive');
    set(dv.negative, 'negative');
    set(dv.conditional, 'conditional');
  }

  // Executor vocabulary: complete/partial/failed
  const cv = definition.completion?.vocabulary;
  if (cv) {
    set(cv.complete, 'positive');
    set(cv.failed, 'negative');
    set(cv.partial, 'conditional');
  }

  return map.size > 0 ? map : undefined;
}
