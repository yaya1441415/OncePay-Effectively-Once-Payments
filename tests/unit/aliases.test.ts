import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { AliasMap } from '../../src/agent/aliases';


test('same real ID always gets the same alias', ()=>{
    
    const aliases = new AliasMap()

    const first = aliases.toAlias('acc-1234abcd-checking')
    const again = aliases.toAlias('acc-1234abcd-checking')
    
    assert.equal(first, 'ACC_1')
    assert.equal(again, "ACC_1")
})

test('system account IDs are returned unchanged', () => {
    
    const aliases  = new AliasMap()

    const System = aliases.toAlias("sys-stripe-clearing")
    assert.equal(System, "sys-stripe-clearing")
})

test('different real IDs get different aliases', () => {
    const aliases  = new AliasMap()
    
    const first = aliases.toAlias('acc-1234abcd-checking')
    const second = aliases.toAlias('acc-1234ghjk-checking')
    
    assert.equal(first, 'ACC_1')
    assert.equal(second, "ACC_2")
})

test('toReal reverses toAlias', () => {
    const aliases  = new AliasMap()
    
    const first = aliases.toAlias('acc-1234abcd-checking')
    const real_id = aliases.toReal(first)

    assert.equal(real_id, 'acc-1234abcd-checking')
})

test('toReal returns undefined for an alias that was never issued', () => {
    const aliases  = new AliasMap()

    aliases.toAlias('acc-1234abcd-checking'); // only ACC_1 exists
    const real = aliases.toReal('ACC_99')
    
    assert.equal(real, undefined)
})

describe('unaliasText', () => {
    test('replaces every known alias in the text', () => {
        const aliases = new AliasMap();
        aliases.toAlias('acc-1234abcd-checking'); // becomes ACC_1
        aliases.toAlias('acc-5678efab-savings');  // becomes ACC_2

        const text = aliases.unaliasText('Move 500 cents from ACC_1 to ACC_2.');

        assert.equal(text, 'Move 500 cents from acc-1234abcd-checking to acc-5678efab-savings.');
    });

    test('leaves an alias that was never issued unchanged', () => {
        const aliases = new AliasMap();
        aliases.toAlias('acc-1234abcd-checking'); // only ACC_1 exists

        const text = aliases.unaliasText('ACC_1 sent money to ACC_7.');

        assert.equal(text, 'acc-1234abcd-checking sent money to ACC_7.');
    });

    test('does not treat ACC_10 as ACC_1 followed by a 0', () => {
        const aliases = new AliasMap();
        aliases.toAlias('acc-1234abcd-checking'); // ACC_1 exists, ACC_10 does not

        const text = aliases.unaliasText('Check ACC_10.');

        assert.equal(text, 'Check ACC_10.');
    });

    test('leaves system account IDs unchanged', () => {
        const aliases = new AliasMap();

        const text = aliases.unaliasText('Credit came from sys-stripe-clearing.');

        assert.equal(text, 'Credit came from sys-stripe-clearing.');
    });
});



describe('reset', () => {
    test('forgets every alias and starts numbering at ACC_1 again', () => {
        const aliases = new AliasMap();
        aliases.toAlias('acc-1234abcd-checking'); // ACC_1
        aliases.toAlias('acc-5678efab-savings');  // ACC_2

        aliases.reset();

        // the old aliases no longer resolve
        assert.equal(aliases.toReal('ACC_1'), undefined);
        assert.equal(aliases.toReal('ACC_2'), undefined);
        // a new ID starts again at ACC_1
        assert.equal(aliases.toAlias('acc-9999ffff-checking'), 'ACC_1');
    });
});

describe('redactText', () => {
    test('replaces a standard customer account ID', () => {
        const aliases = new AliasMap();

        const { text, leaked } = aliases.redactText('{"from":"acc-6c5d8528-checking"}');

        assert.equal(text, '{"from":"ACC_1"}');
        assert.equal(leaked, true);
    });

    test('replaces the whole ID when the label has several parts (seed race accounts)', () => {
        const aliases = new AliasMap();

        const { text } = aliases.redactText('{"from":"acc-6c5d8528-race1-a"}');

        assert.equal(text, '{"from":"ACC_1"}');
        assert.equal(aliases.toReal('ACC_1'), 'acc-6c5d8528-race1-a');
    });

    test('replaces a known ID in any format, wherever it appears', () => {
        const aliases = new AliasMap();
        aliases.toAlias('acc-checking'); // an odd ID, already seen by a tool: ACC_1

        const { text } = aliases.redactText('{"note":"sent to acc-checking by mistake"}');

        assert.equal(text, '{"note":"sent to ACC_1 by mistake"}');
    });

    test('does not replace a short known ID inside a longer word', () => {
        const aliases = new AliasMap();
        aliases.toAlias('acc-x'); // ACC_1

        const { text, leaked } = aliases.redactText('{"status":"acc-xyz"}');

        assert.equal(text, '{"status":"acc-xyz"}');
        assert.equal(leaked, false);
    });

    test('gives the same alias to an ID the tool already aliased', () => {
        const aliases = new AliasMap();
        aliases.toAlias('acc-6c5d8528-checking'); // ACC_1

        const { text } = aliases.redactText('{"again":"acc-6c5d8528-checking"}');

        assert.equal(text, '{"again":"ACC_1"}');
    });

    test('leaves aliases and system accounts alone, and reports no leak', () => {
        const aliases = new AliasMap();
        aliases.toAlias('acc-6c5d8528-checking'); // ACC_1

        const input = '{"from":"ACC_1","to":"sys-stripe-clearing"}';
        const { text, leaked } = aliases.redactText(input);

        assert.equal(text, input);
        assert.equal(leaked, false);
    });

    test('output is still valid JSON', () => {
        const aliases = new AliasMap();
        aliases.toAlias('acc-checking');

        const { text } = aliases.redactText(JSON.stringify({ a: 'acc-6c5d8528-race1-b', b: 'acc-checking' }));

        assert.deepEqual(JSON.parse(text), { a: 'ACC_2', b: 'ACC_1' });
    });
});
