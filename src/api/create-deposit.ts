import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { createHash } from 'node:crypto';
import Stripe from 'stripe';
import { DynamoDBClient, ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const secrets = new SecretsManagerClient({});

const ACCOUNTS_TABLE = requireEnv('ACCOUNTS_TABLE');
const DEPOSITS_TABLE = requireEnv('DEPOSITS_TABLE');
const STRIPE_API_KEY_SECRET_ARN = requireEnv('STRIPE_API_KEY_SECRET_ARN');


const KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const MIN_CENTS = 100;
const MAX_CENTS = 1_000_000;

interface DepositRequest {
    accountId: string;
    amountCents: number;
}


let stripeClient: Stripe | undefined;

async function getStripe(): Promise<Stripe> {
    if(!stripeClient) {
        const { SecretString } = await secrets.send(
            new GetSecretValueCommand({ SecretId: STRIPE_API_KEY_SECRET_ARN }),
        );
    if (!SecretString?.startsWith('sk_')) throw namedError('StripeKeyMissing');
        stripeClient = new Stripe(SecretString, { maxNetworkRetries: 2, timeout: 5000 });
    }
    return stripeClient;
}



//Entry point
export async function handler(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
    try {
        return await createDeposit(event);
    } catch (error) {
        log('error', { error: error instanceof Error ? error.name : 'Unknown' });
        return json(500, { message: 'Internal error' });
    }
}

async function createDeposit(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
    // Who is calling?
    const claims = event.requestContext.authorizer?.claims;
    const userId = claims?.sub;
    if (typeof userId !== 'string' || userId.length === 0) return json(401, { message: 'Unauthorized' });
    if (claims?.token_use !== 'access') return json(401, { message: 'Unauthorized' });

    // 2. Validate the request 
    const key = header(event, 'idempotency-key');
    if(!key || !KEY_PATTERN.test(key)) return json(400, {message: 'Invalid Idempotency-Key'});
    const body = parseBody(event.body)
    if(!body) return json(400, {message: 'Invalid request body'});

    const {Item: account } = await ddb.send(
        new GetCommand({ TableName: ACCOUNTS_TABLE, Key: { accountId: body.accountId }, ConsistentRead: true }),
    );
    if(!account || account.ownerId !== userId || account.accountType !== 'customer') {
        return json(403, {message: 'You can only deposit to your own account'});
    }

    // 3. Record the deposit, or find the one this key already created.
    const depositId = sha256(`deposit\u0000${userId}\u0000${key}`);
    const payloadHash = sha256(JSON.stringify([body.accountId, body.amountCents]))
    const newDeposit = {
        depositId,
        ownerId: userId,
        accountId: body.accountId,
        amountCents: body.amountCents,
        currency: 'CAD',
        payloadHash,
        status: 'CREATED',
        createdAt: new Date().toISOString(),
    };

    let deposit: Record<string, unknown> = newDeposit;
    let replayed = false;
    try {
        await ddb.send(
            new PutCommand({
                TableName: DEPOSITS_TABLE,
                Item: newDeposit,
                ConditionExpression: 'attribute_not_exists(depositId)',
            }),
        );
    } catch(error){
        if(!(error instanceof ConditionalCheckFailedException)) throw error;
        const { Item } = await ddb.send(
            new GetCommand({ TableName: DEPOSITS_TABLE, Key: { depositId }, ConsistentRead: true }),
        );
        if(!Item) throw error
        if(Item.payloadHash !== payloadHash) {
            return json(422, {message: 'Idempotency-Key was already used with a different request'})
        }
        deposit = Item;
        replayed = true;
    }

    // Get the PaymentIntent: reuse the saved one, or create it with Stripe's own idempotency key
    const stripe = await getStripe();
    const savedIntentId = typeof deposit.paymentIntentId === 'string' ? deposit.paymentIntentId : undefined;
    const intent = savedIntentId
        ? await stripe.paymentIntents.retrieve(savedIntentId)
        : await stripe.paymentIntents.create(
            {
            amount: Number(deposit.amountCents),
            currency: 'cad',
            metadata: { depositId, accountId: String(deposit.accountId) },
            automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
            },
            { idempotencyKey: `deposit-${depositId}` },
        );
    
        try {
            await ddb.send(
                new UpdateCommand({
                    TableName: DEPOSITS_TABLE,
                    Key: { depositId },
                    UpdateExpression: 'SET paymentIntentId = :pi, #s = :awaiting, updatedAt = :now',
                    ConditionExpression: '#s = :created',
                    ExpressionAttributeNames: { '#s': 'status' },
                    ExpressionAttributeValues: {
                    ':pi': intent.id,
                    ':awaiting': 'AWAITING_PAYMENT',
                    ':created': 'CREATED',
                    ':now': new Date().toISOString(),
                    },
                }),
            );
        } catch(error) {
            if (!(error instanceof ConditionalCheckFailedException)) throw error;
            
        }
    log('info', { depositId, paymentIntentId: intent.id, replayed })
    return json(
        201, 
        { depositId, paymentIntentId: intent.id, clientSecret: intent.client_secret, status: intent.status },
        replayed ? {'Idempotent-Replayed': 'true'} : {},
    );
}
//Helpers
function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function namedError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

function log(level: 'info' | 'error', fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ level, ...fields }));
}

function json(statusCode: number, body: unknown, headers: Record<string, string> = {}): APIGatewayProxyResult {
    return {
        statusCode,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
        body: JSON.stringify(body),
    };
}

function header(event: APIGatewayProxyEvent, name: string): string | undefined {
    const found = Object.entries(event.headers ?? {}).find(([k]) => k.toLowerCase() === name);
    return found?.[1] ?? undefined;
}

function parseBody(raw:string | null): DepositRequest | undefined {
    if(!raw) return undefined 
    let value: unknown
    try{
        value = JSON.parse(raw)
    } catch {
        return undefined;
    }

    if(typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const keys = Object.keys(value);
    if(keys.some((k)=> k !== 'accountId' && k !== 'amountCents')) return undefined;
    const {accountId, amountCents} = value as Record<string, unknown>;
    if (typeof accountId !== 'string' || accountId.length < 1|| accountId.length > 64) return undefined;
    if (typeof amountCents !== 'number' || !Number.isInteger(amountCents)) return undefined;
    if (amountCents < MIN_CENTS || amountCents > MAX_CENTS) return undefined;
    return { accountId, amountCents };
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

