import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { AliasMap } from '../aliases';
import { ToolErrorBase } from './types';


const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const ACCOUNTS_TABLE  = process.env.ACCOUNTS_TABLE;
if (!ACCOUNTS_TABLE) {
  throw new Error('Missing required environment variable: ACCOUNTS_TABLE');
}

const ACCOUNT_REF_PATTERN = /^(ACC_[1-9][0-9]*|sys-[a-z0-9-]+)$/;

type AccountItem = {
    accountId: string;
    ownerId?: string;
    accountType: 'customer' | 'system';
    balanceCents: number;
    currency: string;
}

type AccountView = {
    account: string;
    accountType: 'customer' | 'system';
    balanceCents: number;
    currency: string;
};

type AccountError =
  ToolErrorBase<'INVALID_ACCOUNT_REF' | 'UNKNOWN_ACCOUNT_ALIAS' | 'NOT_FOUND' | 'READ_FAILED'>
  & { account: string };

export type GetAccountResult = AccountView | AccountError


export async function getAccount(account: string, aliases: AliasMap): Promise<GetAccountResult> {
    // Format check
    if(!ACCOUNT_REF_PATTERN.test(account)) {
        return {
            error: 'INVALID_ACCOUNT_REF',
            message: 'Use an account alias like ACC_1 exactly as returned by another tool, or a system account starting with sys-.',
            account,
        }
    }
    
    // alias -> real ID
    const realId = aliases.toReal(account)
    if(!realId) {
        return {
            error: 'UNKNOWN_ACCOUNT_ALIAS',
            message: 'This alias was not returned by any tool in this investigation. Only use aliases from tool results.',
            account,
        }
    }

    // 3. read
    let item: AccountItem | undefined;
    try {
        item = await readAccountItem(realId)
    } catch(err) {
        console.error(JSON.stringify({ msg: 'get_account_failed', account, err: String(err) }))
        return {
            error: 'READ_FAILED',
            message: 'Account data could not be read right now. Say so instead of guessing.',
            account,
        }
    }

    // not found
    if(!item) {
        return {
            error: 'NOT_FOUND',
            message: 'No account with this reference exists. It may have been deleted. This can explain DESTINATION_ACCOUNT_NOT_FOUND or SOURCE_ACCOUNT_NOT_FOUND.',
            account,
        };
    }

    //5 trimmed View
    return {
        account,
        accountType: item.accountType,
        balanceCents: item.balanceCents,
        currency: item.currency,
    }
}


async function readAccountItem(accountId: string): Promise<AccountItem | undefined> {
    const res = await ddb.send(new GetCommand({
        TableName: ACCOUNTS_TABLE,
        Key: { accountId },
        ConsistentRead: true,
    }));
    return res.Item as AccountItem | undefined;
}

