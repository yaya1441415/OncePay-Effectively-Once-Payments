import { AliasMap } from "../src/agent/aliases";
import { get_transaction } from "../src/agent/tools/getTransaction";
import { getAccount } from "../src/agent/tools/getAccount";
//manual test script:
//runs your getTransaction function against 
// your real dev table and prints what it returns.


const cases: {label: string; input: string}[] =[ 
    {label: 'COMPLETED', input: '4a5ae87e5424bb6aee24ced374bccf109d834d8fc4c2986e5374d17ab6e6465e' },
    {label: 'FAILED', input: 'a85112ce28d17e3e838e934289776fd253963bda8d75ca3eafbba8be085b4663'},
    {label: 'NOT_FOUND', input: '0'.repeat(64) },
    {label: 'INVALID', input: 'ACC_1'},
]

const accountCases = [
    { label: 'ACCOUNT EXISTS (ACC_1)', input: 'ACC_1' },
    { label: 'ACCOUNT DELETED (ACC_3)', input: 'ACC_3' },
    { label: 'UNKNOWN ALIAS (ACC_7)', input: 'ACC_7' },
    { label: 'SYSTEM ACCOUNT', input: 'sys-opening-balances' },
    { label: 'REAL ID REFUSED', input: 'acc-6c5d8528-checking' },
];

async function main() {
    const aliases = new AliasMap()
    for (const c of cases) {
        const startedDate = Date.now()
        const result = await get_transaction(c.input, aliases)
        const ms = Date.now()-startedDate

        console.log(`\n=== ${c.label} (${ms} ms) ===`);
        console.log(JSON.stringify(result, null, 2));
    }  
    
    for (const c of accountCases) {
        const started = Date.now();
        const result = await getAccount(c.input, aliases);
        console.log(`\n=== ${c.label} (${Date.now() - started} ms) ===`);
        console.log(JSON.stringify(result, null, 2));
    }


    console.log('\n=== ALIAS MAP (never sent to the model) ===');
    console.log(aliases.entries());
    console.log('toReal("ACC_7") =', aliases.toReal('ACC_7'));
    console.log(aliases.unaliasText('Transfer failed because ACC_3 does not exist.'));

}

main().catch((err) => {
    console.error('Script failed:', err);
    process.exit(1);
});