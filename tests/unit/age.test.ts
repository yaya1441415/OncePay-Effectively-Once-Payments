import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ageSecondsFrom } from '../../src/agent/tools/age';

const NOW = Date.parse('2026-12-07T12:00:00Z')


describe('ageSecondsFrom', () => {
    test('counts whole seconds since creation', () => {
        assert.equal(ageSecondsFrom('2026-12-07T11:55:00Z', NOW), 300);
    });

    test('rounds down partial seconds', () => {
        assert.equal(ageSecondsFrom('2026-12-07T11:59:58.500Z', NOW), 1);
    });

    test('returns null for an unreadable date, not 0', () => {
        assert.equal(ageSecondsFrom('not-a-date', NOW), null);
    });

    test('returns null for an empty date', () => {
        assert.equal(ageSecondsFrom('', NOW), null);
    });

    test('a creation time in the future counts as age 0', () => {
        assert.equal(ageSecondsFrom('2026-12-07T12:00:05Z', NOW), 0);
    });
});