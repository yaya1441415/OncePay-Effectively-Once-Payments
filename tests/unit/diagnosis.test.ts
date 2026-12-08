import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { validateDiagnosis } from '../../src/agent/diagnosis';

// In every test, only get_transaction was called during the investigation
const called = new Set(['get_transaction']);

// A fresh, fully valid answer for each test: every test breaks exactly one thing
function valid() {
    return {
        root_cause: 'INSUFFICIENT_FUNDS',
        summary: 'Source balance was below the amount.',
        evidence: [{ tool: 'get_transaction', finding: 'status FAILED, failureReason INSUFFICIENT_FUNDS' }],
        suggested_action: 'Retry with a new Idempotency-Key after a top-up.',
        confidence: 'high',
    };
}

// Assert a rejection, and that the reason sent back to the model mentions what was wrong
function assertRejected(input: unknown, reasonPattern: RegExp) {
    const result = validateDiagnosis(input, called);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, reasonPattern);
}

describe('validateDiagnosis: accepts', () => {
    test('a valid diagnosis, returned unchanged', () => {
        const result = validateDiagnosis(valid(), called);
        assert.equal(result.ok, true);
        if (result.ok) assert.deepEqual(result.diagnosis, valid());
    });

    test('evidence from several tools when all of them were called', () => {
        const input = {
            ...valid(),
            evidence: [
                { tool: 'get_transaction', finding: 'status FAILED' },
                { tool: 'get_account', finding: 'balanceCents 0' },
            ],
        };
        const result = validateDiagnosis(input, new Set(['get_transaction', 'get_account']));
        assert.equal(result.ok, true);
    });
});

describe('validateDiagnosis: shape rules', () => {
    test('rejects null', () => {
        assertRejected(null, /object/);
    });

    test('rejects a plain string', () => {
        assertRejected('INSUFFICIENT_FUNDS', /object/);
    });

    test('rejects a root_cause that is not on the list', () => {
        assertRejected({ ...valid(), root_cause: 'COSMIC_RAYS' }, /root_cause/);
    });

    test('rejects a root_cause in the wrong case', () => {
        assertRejected({ ...valid(), root_cause: 'insufficient_funds' }, /root_cause/);
    });

    test('rejects an empty summary', () => {
        assertRejected({ ...valid(), summary: '' }, /summary/);
    });

    test('rejects an empty evidence list', () => {
        assertRejected({ ...valid(), evidence: [] }, /evidence/);
    });

    test('rejects an evidence item with no tool', () => {
        assertRejected({ ...valid(), evidence: [{ finding: 'status FAILED' }] }, /tool/);
    });

    test('rejects an evidence item with an empty finding', () => {
        assertRejected({ ...valid(), evidence: [{ tool: 'get_transaction', finding: '' }] }, /finding/);
    });

    test('rejects an empty suggested_action', () => {
        assertRejected({ ...valid(), suggested_action: '' }, /suggested_action/);
    });

    test('rejects a confidence that is not high, medium or low', () => {
        assertRejected({ ...valid(), confidence: 'very high' }, /confidence/);
    });
});

describe('validateDiagnosis: grounding rule', () => {
    test('rejects evidence citing a tool that was not called, and names it', () => {
        const input = { ...valid(), evidence: [{ tool: 'get_account', finding: 'balanceCents 0' }] };
        assertRejected(input, /get_account/);
    });

    test('rejects when only one of several evidence items is invented', () => {
        const input = {
            ...valid(),
            evidence: [
                { tool: 'get_transaction', finding: 'status FAILED' },
                { tool: 'get_account', finding: 'balanceCents 0' }, // never called
            ],
        };
        assertRejected(input, /get_account/);
    });

    test('rejects citing submit_diagnosis itself as evidence', () => {
        const input = { ...valid(), evidence: [{ tool: 'submit_diagnosis', finding: 'I decided so' }] };
        assertRejected(input, /submit_diagnosis/);
    });
});
