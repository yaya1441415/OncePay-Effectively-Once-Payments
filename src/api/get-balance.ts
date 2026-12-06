import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

//GET /accounts and GET /accounts/{id}

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const ACCOUNTS_TABLE = process.env.ACCOUNTS_TABLE!;
if(!ACCOUNTS_TABLE) {
    throw new Error('Missing required environment variable: ACCOUNTS_TABLE');
}


//1. Domain Interfaces for type safety
interface AccountItem {
    accountId: string;
    ownerId: string;
    balanceCents: number;
    currency: string;
    accountType: string;
}

export async function handler(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
    const claims = event.requestContext.authorizer?.claims;
    if(!claims?.sub || claims.token_use !== 'access') {
        return reply(401, { message: 'Unauthorized' });
    }

    // no id in the path means "list my accounts"
    const accountId = event.pathParameters?.id
    if(accountId && accountId.length>64) {
        return reply(400, { message: 'Invalid account id' });
    }

    try{
        if (!accountId) {
            const accounts = await getAccountsByOwner(claims.sub);
            return reply(200, { accounts: accounts.map(toResponse) });
        }

        const account = await getAccountById(accountId);

        // same answer for "doesn't exist" and "not yours", so nothing leaks
        if (!account || account.ownerId !== claims.sub) {
            return reply(404, { message: 'Account not found' });
        }

        return reply(200, toResponse(account));
    } catch(error) {
        console.error(JSON.stringify({
            level: 'ERROR',
            msg: 'unhandled',
            error: error instanceof Error ? error.name : 'Unknown',
        }));
        return reply(500, { message: 'Internal error' });
    }
}


// ---------- helpers ----------
async function getAccountById(accountId: string): Promise<AccountItem | null> {
    const { Item } = await ddb.send(new GetCommand({
        TableName: ACCOUNTS_TABLE,
        Key: { accountId },
        ConsistentRead: true,
    }));
    return (Item as AccountItem) ?? null;
}

// index reads are eventually consistent: a balance here can lag a moment behind
async function getAccountsByOwner(ownerId: string): Promise<AccountItem[]> {
    const accounts: AccountItem[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
        const res = await ddb.send(new QueryCommand({
            TableName: ACCOUNTS_TABLE,
            IndexName: 'ByOwner',
            KeyConditionExpression: 'ownerId = :owner',
            ExpressionAttributeValues: { ':owner': ownerId },
            ExclusiveStartKey: startKey,
        }));
        accounts.push(...((res.Items ?? []) as AccountItem[]));
        startKey = res.LastEvaluatedKey; //dynamoDB returns at most one MB
    } while (startKey);
    return accounts;
}

// only the fields the caller needs
function toResponse(account: AccountItem) {
    const { accountId, balanceCents, currency, accountType } = account;
    return { accountId, balanceCents, currency, accountType };
}

function reply(statusCode: number, body: unknown): APIGatewayProxyResult {
    return {
        statusCode,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        body: JSON.stringify(body),
    };
}
