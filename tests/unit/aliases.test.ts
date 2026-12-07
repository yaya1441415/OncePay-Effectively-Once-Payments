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
