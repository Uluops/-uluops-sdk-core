/**
 * Canonical decision register: the strings every UluOps layer classifies the same way.
 *
 * The core register (`CORE_REGISTER`, below) holds the decision strings the execution
 * layers emit:
 * - Validators: PASS / WARN / FAIL (and APPROVED / PROCEED / BLOCKED)
 * - Executors:  COMPLETE / PARTIAL / FAILED
 * - Explorers:  EXPLORED (positive)
 * - Workflows:  SHIP / HOLD / BLOCK
 * - Any agent:  INVALID, the reserved run-invalid string (below)
 * Phase outcomes (passed / warned / blocked / skipped / aborted) are gate results, not
 * decisions, and are not in the register: `classifyDecision('blocked')` is `neutral`.
 *
 * The register assigns categories; it does not decide what a category does at a gate.
 * Each consumer's gate decides that: for example, whether a `positive` from an explorer
 * counts toward `allGatesPassed`.
 *
 * Cognitive lens agents (analysts, forecasters, explorers) also declare custom words in
 * their ADL definitions (HARMONIOUS/DISORDERED, CLEAR/BEWITCHED). `buildVocabularyMap`
 * turns a definition's `decisions.vocabulary` or `completion.vocabulary` into a
 * `DecisionVocabularyMap` that `classifyDecision` consults first.
 *
 * Lookup order, per function:
 * - `classifyDecision(decision, map?)`: the map, then the core register, then `neutral`.
 * - `resolveDecisionCategory(result)`: the result's stamped `decisionCategory`, then the
 *   core register over its `decision` (no map), then `neutral`.
 *
 * `invalid` (ADL S2b spec v0.3.16, OQ-47a–c, Alex 2026-11-07) is not a pole. It
 * is what a run reports when one of its own `run` auto-fails (a check on the
 * run's output or inputs, not on the target) cannot be corrected: the run could
 * not judge, so it states no verdict on the target. It has exactly one string,
 * `INVALID`, in the core register, never in an agent vocabulary, because the
 * tracker classifies a saved decision by its string alone (ops-uluops-api
 * `services/run/mutations.ts`, OQ-2): a per-agent token would read neutral
 * there. A consumer's gate must treat it as fail-closed: `@uluops/core` and the
 * tracker do from the releases that adopt this one, and a consumer that compares
 * categories with `===` passes it until it adds the case. Mapping it to `negative`
 * instead was rejected: a scored negative only caps a phase at `warned`, and it would
 * record a run fault as a verdict on the target.
 *
 * Lives in @uluops/sdk-core (moved from @uluops/core 2026-07-22, OQ-1b of the
 * save-run-decision-semantics spec): the module is pure and dependency-free,
 * and consumers like ops-uluops-api need the register without @uluops/core's
 * AI-SDK dependency stack. @uluops/core re-exports it unchanged.
 */

/**
 * The category a decision string classifies as.
 * - `positive`, `negative`, `conditional`: the verdict poles.
 * - `invalid`: not a verdict. The run could not judge its target (one of its own checks
 *   on its output or inputs failed and could not be corrected). Gates should fail
 *   closed on it.
 * - `neutral`: unknown to the register and to any vocabulary supplied, or no decision.
 *
 * Widened with `invalid` in 0.20.0. Exhaustive switches and `Record<DecisionCategory, …>`
 * fail to compile until they handle it; `===` comparisons do not, so audit them.
 */
export type DecisionCategory = 'positive' | 'negative' | 'conditional' | 'neutral' | 'invalid';

/**
 * The core register, the one table the classifier and the vocabulary guard both read.
 * APPROVED/PROCEED/BLOCKED were added 2026-07-22 (issue 44a7a67c): genuine gate verdicts
 * in the corpus that had read neutral, out of step with ops-api's interim register
 * (save-run-decision-semantics spec v0.2.1, OQ-6a). INVALID was added 2026-11-07
 * (OQ-47a). PARTIAL is `conditional`, not negative: partial completion is progress.
 */
const CORE_REGISTER: ReadonlyMap<string, DecisionCategory> = new Map<string, DecisionCategory>([
  ['PASS', 'positive'], ['SHIP', 'positive'], ['COMPLETE', 'positive'], ['EXPLORED', 'positive'],
  ['APPROVED', 'positive'], ['PROCEED', 'positive'],
  ['FAIL', 'negative'], ['FAILED', 'negative'], ['BLOCK', 'negative'], ['BLOCKED', 'negative'],
  ['WARN', 'conditional'], ['HOLD', 'conditional'], ['PARTIAL', 'conditional'],
  ['INVALID', 'invalid'],
]);

/**
 * Maps decision strings to categories, consulted by `classifyDecision` before the core
 * register. Build one with `buildVocabularyMap`, which refuses entries that name a
 * register string. A map you construct yourself is trusted as given: its entries take
 * precedence over the register.
 */
export type DecisionVocabularyMap = ReadonlyMap<string, DecisionCategory>;

/**
 * Classify a decision string into a canonical category.
 *
 * @param decision - The raw decision string from an agent result
 * @param vocabularyMap - Optional map, usually from `buildVocabularyMap`.
 *   When provided, it is checked before the core register.
 *   Matching is exact and case-sensitive: `'invalid'` is `neutral`.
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

  return CORE_REGISTER.get(decision) ?? 'neutral';
}

/**
 * Resolve the canonical category for any execution result.
 *
 * Lookup order (see the module header): the result's pre-resolved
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
 *   result resolves `'neutral'` (never for a register string such as `INVALID`, which
 *   resolves `'invalid'`) — the mixed-version blind spot (issue 3e74bc69):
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

/*
 * The vocabulary guard. classifyDecision checks a supplied map before the core register,
 * so without this guard a definition could declare e.g. `decisions.vocabulary.positive:
 * "FAIL"` and have a literal FAIL classify (and be stamped, and propagate) as positive
 * through every downstream gate (CWE-345; security-analyst F-1, ship cycle 0.30.0). The
 * vocabulary slots exist to classify CUSTOM words (HARMONIOUS, BEWITCHED), never to
 * reassign the register. Entries naming a register string, INVALID included (OQ-47a), are
 * ignored; the register then classifies them, and a definition that redundantly declares
 * an agreeing mapping (positive: 'PASS') loses nothing. The guard is this function's: a
 * map built some other way and passed to classifyDecision is trusted as given.
 */
/**
 * Build a DecisionVocabularyMap from an agent definition's vocabulary fields.
 * Handles both validator (decisions.vocabulary) and executor (completion.vocabulary) shapes.
 *
 * @param definition - Partial agent definition carrying either (or both) vocabulary
 *   sections. Validator terms map positive/negative/conditional; executor terms map
 *   complete→positive, failed→negative, partial→conditional.
 * @returns A {@link DecisionVocabularyMap} from decision string to category, or
 *   `undefined` if neither section is present or populated. Pass it as the second
 *   argument to {@link classifyDecision}. An entry that names a core-register string
 *   (`PASS`, `FAIL`, `INVALID`, …) is silently ignored, in any slot.
 * @example
 * ```typescript
 * const vocab = buildVocabularyMap(agentDefinition.agent);
 * classifyDecision('HARMONIOUS', vocab); // resolves via the agent's custom vocabulary
 * ```
 */
export function buildVocabularyMap(definition: {
  decisions?: { vocabulary?: { positive?: string; negative?: string; conditional?: string | null } };
  completion?: { vocabulary?: { complete?: string; partial?: string; failed?: string } };
}): DecisionVocabularyMap | undefined {
  const map = new Map<string, DecisionCategory>();
  const set = (term: string | null | undefined, category: DecisionCategory) => {
    if (term && !CORE_REGISTER.has(term)) map.set(term, category);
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
