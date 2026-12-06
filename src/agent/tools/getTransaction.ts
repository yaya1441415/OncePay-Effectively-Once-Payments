import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { isValidTransactionId } from '../../shared/ids';
import { AliasMap } from '../aliases';
// it takes transactionId and returns a smalle cleaned up object 
//not the reaw DynamoDB item
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const TRANSACTIONS_TABLE = process.env.TRANSACTIONS_TABLE
if(!TRANSACTIONS_TABLE ) { //Fail Fast Envirnement Initialization
    throw new Error('Missing required envirnement variabels: TRANSACTIONS_TABLE')    
} 

type ToolError = {
    error : 'NOT_FOUND' | 'READ_FAILED'|'INVALID_ID',
    transactionId: string,
    message:string

}

type TransactionItem = {
    transactionId: string;
    status: 'PENDING' | 'COMPLETED' | 'FAILED';
    failureReason?: string;
    amountCents: number;
    fromAccountId: string;
    toAccountId: string;
    createdAt: string;
    sweepCount?: number;
    lastSweptAt?: string;
};

type TransactionView = Omit<TransactionItem, 'sweepCount' | 'fromAccountId' | 'toAccountId'> & {
    sweepCount: number;
    ageSeconds: number;
    fromAccount: string;
    toAccount: string;
};

type GetTransactionResult = TransactionView | ToolError


export async function get_transaction(transactionId:string, aliases: AliasMap): Promise<GetTransactionResult> {
    // validate transactionID
    if(!isValidTransactionId(transactionId)){
        return {
            error: 'INVALID_ID',
            message: 'transactionId must be 64 lowercase hex characters. Check the ID you were given.',
            transactionId
        }
    }

    let item: TransactionItem | undefined;
    try{
        item = await getTransaction(transactionId)
    }catch(err) {
        console.error(JSON.stringify({ msg: 'get_transaction_failed', transactionId, err: String(err) }));
        return {
            error: 'READ_FAILED',
            message: 'Transaction data could not be read right now. Say so instead of guessing.',
            transactionId,
        };
    }

    // Not Found
    if(!item) {
        return {
            error: 'NOT_FOUND',
            message: 'No transaction with this ID exists. Check the ID; do not retry with the same ID.',
            transactionId,
        };
    }
    const parsedData = Date.parse(item.createdAt)
    const ageSeconds = Number.isNaN(parsedData)
        ? 0
        : Math.max(0, Math.floor((Date.now()-parsedData) / 1000));
    
    
    //trimmed View
    return {
        transactionId: item.transactionId,
        status: item.status,
        failureReason: item.failureReason,
        amountCents: item.amountCents,
        fromAccount: aliases.toAlias(item.fromAccountId),
        toAccount: aliases.toAlias(item.toAccountId),
        createdAt: item.createdAt,
        ageSeconds: Math.floor((Date.now() - Date.parse(item.createdAt)) / 1000),
        sweepCount: item.sweepCount ?? 0,
        lastSweptAt: item.lastSweptAt,
    }

}

async function getTransaction(id:string) {
    const res = await ddb.send(new GetCommand({
        TableName: TRANSACTIONS_TABLE,
        Key: {transactionId: id},
        ConsistentRead: true,
    }))
    return res.Item as TransactionItem | undefined;
}