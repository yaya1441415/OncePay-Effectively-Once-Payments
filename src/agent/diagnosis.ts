// The agent's final answer and the rules it must pass before anyone sees it.
// Pure: no AWS, no env vars, no other agent modules, so it can be unit-tested directly.

export const ROOT_CAUSES = [
    'DESTINATION_ACCOUNT_NOT_FOUND',
    'SOURCE_ACCOUNT_NOT_FOUND',
    'INSUFFICIENT_FUNDS',
    'STUCK_PENDING',
    'SWEEPER_GAVE_UP',
    'TRANSACTION_NOT_FOUND',
    'NO_PROBLEM',
    'UNKNOWN',
] as const;

export const CONFIDENCE = ['high', 'medium', 'low'] as const;

export type Diagnosis = {
    root_cause: (typeof ROOT_CAUSES)[number];
    summary: string;
    evidence: { tool: string; finding: string }[];
    suggested_action: string;
    confidence: (typeof CONFIDENCE)[number];
};

export type ValidationResult =
    | { ok: true; diagnosis: Diagnosis }
    | { ok: false; reason: string };

/**
 * The only check between the model's answer and a human. It enforces:
 * - root_cause comes from the fixed list
 * - every evidence item cites a tool that was actually called, so evidence can't be invented
 * - every field is present and well-formed
 * On failure, `reason` is sent back to the model for its one correction.
 *
 * @param input       the model's submit_diagnosis input, untrusted
 * @param calledTools names of the data tools called in this run
 */
export function validateDiagnosis(input: unknown, calledTools: ReadonlySet<string>): ValidationResult {
    const d = input as Partial<Diagnosis>;
    if (!d || typeof d !== 'object') return { ok: false, reason: 'Input must be an object.' };

    if (!ROOT_CAUSES.includes(d.root_cause as Diagnosis['root_cause']))
        return { ok: false, reason: `root_cause must be one of: ${ROOT_CAUSES.join(', ')}.` };

    if (typeof d.summary !== 'string' || d.summary.length === 0)
        return { ok: false, reason: 'summary must be a non-empty string.' };

    if (!Array.isArray(d.evidence) || d.evidence.length === 0)
        return { ok: false, reason: 'evidence must list at least one finding.' };

    for (const e of d.evidence) {
        if (typeof e?.tool !== 'string' || typeof e?.finding !== 'string')
            return { ok: false, reason: 'Each evidence item needs "tool" and "finding" strings.' };

        // A citation that says nothing is not evidence
        if (e.finding.length === 0)
            return { ok: false, reason: `evidence from ${e.tool} has an empty finding; say what the tool returned.` };

        if (!calledTools.has(e.tool))
            return { ok: false, reason: `evidence cites ${e.tool}, which was not called in this investigation.` };
    }

    if (typeof d.suggested_action !== 'string' || d.suggested_action.length === 0)
        return { ok: false, reason: 'suggested_action must be a non-empty string.' };

    if (!CONFIDENCE.includes(d.confidence as Diagnosis['confidence']))
        return { ok: false, reason: 'confidence must be high, medium or low.' };

    return { ok: true, diagnosis: d as Diagnosis };
}
