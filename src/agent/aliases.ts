// ALiasMap: during one agent run, 
// it gives each real account ID a 
// short made-up name (ACC_1, ACC_2, …) 
// and remembers the pairs. tool results 
// contain real account IDs which you 
// you don't want the model to know

const SYSTEM_PREFIX = 'sys-';//system IDs are unchanged in both directions.

export const ACCOUNT_ID_PATTERN = /acc-[0-9a-f]{8}-[a-z0-9]+/g;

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
     * Scans text for real acount ID matching ACCOUNT\_ID\_PATTERN
     * and replaes them with their assigned aliases
     * 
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