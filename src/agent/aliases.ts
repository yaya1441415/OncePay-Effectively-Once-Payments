// ALiasMap: during one agent run, 
// it gives each real account ID a 
// short made-up name (ACC_1, ACC_2, …) 
// and remembers the pairs. tool results 
// contain real account IDs which you 
// you don't want the model to know

const SYSTEM_PREFIX = 'sys-';//system IDs are unchanged in both directions.

// Customer account IDs: acc-<8 hex of the owner's sub>-<one or more label parts>,
// e.g. acc-6c5d8528-checking or acc-6c5d8528-race1-a (see scripts/seed-accounts.ts)
export const ACCOUNT_ID_PATTERN = /\bacc-[0-9a-f]{8}(?:-[a-z0-9]+)+/g;

// Characters that can be part of an ID: a known ID only counts as found when it isn't
// part of a longer word (so a short ID can't match inside other text)
const ID_CHAR = '[A-Za-z0-9_-]';

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class AliasMap {
    //O(1) look-ups in both directions
    private realToAlias = new Map<string, string>();
    private aliasToReal = new Map<string, string>();
    private nextNumber = 1;

    /**
     * Converts a real account ID to a short alias (e.g., ACC\_1).
     * System accounts (sys-\*) are returned as-is.
     */
    toAlias(realId: string): string {
        //SYSTEM acc -> return it unchnanged
        if(realId.startsWith(SYSTEM_PREFIX)) return realId

        //Already seen -> return the same alias
        const existing = this.realToAlias.get(realId);
        if(existing) return existing

        //New -> create <acc_<next number>
        const alias = `ACC_${this.nextNumber++}`;
        this.realToAlias.set(realId, alias);
        this.aliasToReal.set(alias, realId);
        return alias
    }

    //Resolves a short alias back to the original real account ID.
    toReal(alias: string): string|undefined {
        if (alias.startsWith(SYSTEM_PREFIX)) return alias;
        return this.aliasToReal.get(alias) // undefined if teh alias never been used
    }

    /**
     * Last line of defence before text goes to the model: replaces every real account ID
     * with its alias. Two passes:
     * 1. anything shaped like a customer account ID (catches IDs no tool aliased)
     * 2. every real ID this map already knows, whatever its format (catches odd IDs
     *    such as a transfer to a non-existent "acc-checking")
     * `leaked` is true when anything was replaced: a tool returned a real ID it should
     * have aliased itself, which is worth a warning.
     */
    redactText(text: string): { text: string; leaked: boolean } {
        let leaked = false;

        let safe = text.replace(ACCOUNT_ID_PATTERN, (realId) => {
            leaked = true;
            return this.toAlias(realId);
        });

        // Longest first, so a short ID never replaces part of a longer one
        const known = [...this.realToAlias.keys()].sort((a, b) => b.length - a.length);
        for (const realId of known) {
            const whole = new RegExp(`(?<!${ID_CHAR})${escapeRegExp(realId)}(?!${ID_CHAR})`, 'g');
            safe = safe.replace(whole, () => {
                leaked = true;
                return this.realToAlias.get(realId)!;
            });
        }

        return { text: safe, leaked };
    }

    /**
     * The reverse, for showing results to a human: replaces aliases (ACC_1, ...)
     * in text with the real account IDs. Unknown aliases are left as they are.
     */
    unaliasText(text: string): string {
        return text.replace(/\bACC_\d+\b/g, (alias) => this.aliasToReal.get(alias) ?? alias)
    }

    //return all the stored aliases
    entries(): [string, string][] {
        return [...this.aliasToReal.entries()];
    }

    //Resets the map state for a new agent run.
    reset(): void { 
        this.realToAlias.clear(); 
        this.aliasToReal.clear(); 
        this.nextNumber = 1; 
    }

}