import { createHash } from 'node:crypto';

const SEPARATOR = '\u0000';// a character that can't appear in a user ID or key
export const OPEN_SHARD_COUNT = 10;
const TRANSACTION_ID_PATTERN = /^[0-9a-f]{64}$/;



//fingerprints your sub+key
export function transactionIdFor(userId: string, idempotencyKey: string): string {
    return createHash('sha256')
        .update(`${userId}${SEPARATOR}${idempotencyKey}`)
        .digest('hex')
}

export function openShardKey(shard: number): string {
    return `OPEN#${shard}`;
}

export function openShardFor(transactionId: string): string {
    const n = parseInt(transactionId.slice(0, 8), 16);
    return openShardKey(n % OPEN_SHARD_COUNT);
}

export function payloadHashFor(fromAccountId: string, toAccountId: string, amountCents: number): string {
    return createHash('sha256')
        .update(JSON.stringify([fromAccountId, toAccountId, amountCents]))
        .digest('hex')
}

export function isValidTransactionId(id: string): boolean {
    return TRANSACTION_ID_PATTERN.test(id)
}

