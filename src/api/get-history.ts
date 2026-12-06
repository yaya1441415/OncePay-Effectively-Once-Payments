import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

//GET /accounts/{id}/history


//1. Domain Interfaces for type safety
interface AccountItem {
    accountId: string;
    ownerId: string;
    balanceCents: number;
    currency: string;
    accountType: string;
}

interface PaginatedLedgerHistory {
    entries: Array<{
        transactionId: string;
        amountCents: number, 
        postedAt: string;
    }>;
    nextCursor?: string;
}

interface LedgerEntryItem {
    accountId: string;
    transactionId: string;
    entryId: string;
    amountCents: number;
    postedAt: string;
}


const ACCOUNTS_TABLE = process.env.ACCOUNTS_TABLE!;
const LEDGER_TABLE = process.env.LEDGER_TABLE;
if(!LEDGER_TABLE || !ACCOUNTS_TABLE) {
    throw new Error('Missing required envirnement variabels: ACCOUNTS_TABLE or LEDGER_TABLE')    
} 


const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))





export async function handler(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
   // Fail-Safe Authorization check.
    const claims = event.requestContext.authorizer?.claims;
    if(!claims?.sub || claims.token_use !== 'access') {
        return reply(401, { message: 'Unauthorized' });
    }

    // Input validation
    const accountId = event.pathParameters?.id
    if(!accountId || accountId.length>64) {
        return reply(400, { message: 'Invalid account id' });
    }

    // ?cursor= from the previous page, if any
    const cursor = event.queryStringParameters?.cursor;
    const exclusiveStartKey = cursor ? decodeCursor(cursor, accountId) : undefined;
    if(cursor && !exclusiveStartKey) {
        return reply(400, { message: 'Invalid cursor' });
    }

    try {
        //is it their account?
        const account = await getAccountById(accountId)
        if (!account || account.ownerId !== claims.sub) {
            return reply(404, { message: 'Account not found' });
        }

        // query the index
        const history = await getLedgerHistoryByAccountId(accountId, 20, exclusiveStartKey);


        return reply(200, {
            accountId, 
            entries: history.entries,
            ...(history.nextCursor && {nextCursor: history.nextCursor}),
        });
    }catch(error) {
        console.error(JSON.stringify({
            level: 'ERROR',
            msg: 'unhandled',
            error: error instanceof Error ? error.name : 'Unknown',
        }));
        return reply(500, { message: 'Internal error' });
    }
}


//Helpers 
async function getAccountById(accountId: string): Promise<AccountItem | null> {
    const { Item } = await ddb.send(new GetCommand({
        TableName: ACCOUNTS_TABLE,
        Key: { accountId },
        ConsistentRead: true,
    }));

    return (Item as AccountItem) ?? null
}


async function getLedgerHistoryByAccountId(
    accountId: string, 
    limit = 20, 
    exclusiveStartKey?: Record<string, unknown>
): Promise<PaginatedLedgerHistory> {
    const { Items, LastEvaluatedKey } = await ddb.send( 
        new QueryCommand({ 
            TableName: LEDGER_TABLE, 
            IndexName: 'ByAccount', 
            KeyConditionExpression: 'accountId = :id', 
            ExpressionAttributeValues: { ':id': accountId }, 
            ScanIndexForward: false, // Newest first 
            Limit: limit, 
            ExclusiveStartKey: exclusiveStartKey, 
        }) 
    );
    const rawItems = (Items ?? []) as LedgerEntryItem[]; 
    const entries = rawItems.map((e) => ({ 
        transactionId: e.transactionId, 
        amountCents: e.amountCents, 
        postedAt: e.postedAt, 
    }));

    const nextCursor = LastEvaluatedKey
        ? Buffer.from(JSON.stringify(LastEvaluatedKey)).toString('base64url') //safe inside a URL
        : undefined

    return {entries, nextCursor};
    
}

// the cursor comes from the client, so trust nothing in it
function decodeCursor(cursor: string, accountId: string): Record<string, unknown> | undefined {
    let data: unknown;
    try {
        data = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    } catch {
        return undefined;
    }
    if (typeof data !== 'object' || data === null) return undefined;

    const key = data as Partial<LedgerEntryItem>;
    // a cursor made for another account is refused
    if (key.accountId !== accountId) return undefined;
    if (typeof key.postedAt !== 'string' || typeof key.transactionId !== 'string' || typeof key.entryId !== 'string') {
        return undefined;
    }
    // rebuild the key, so extra fields are dropped
    return { accountId, postedAt: key.postedAt, transactionId: key.transactionId, entryId: key.entryId };
}

function reply(statusCode: number, body: unknown): APIGatewayProxyResult {
    return {
        statusCode,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        body: JSON.stringify(body),
    };
}
