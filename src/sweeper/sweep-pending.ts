import { DynamoDBClient, ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { OPEN_SHARD_COUNT, openShardKey } from '../shared/ids';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sqs = new SQSClient({});

const TRANSACTIONS_TABLE = process.env.TRANSACTIONS_TABLE!;
const QUEUE_URL = process.env.QUEUE_URL!;
const STALE_AFTER_SECONDS = Number(process.env.STALE_AFTER_SECONDS ?? '300');
const RESWEEP_AFTER_SECONDS = Number(process.env.RESWEEP_AFTER_SECONDS ?? '900');
const INDEX_NAME = 'OpenTransactions';
const MAX_PER_RUN = 100;   // bound one run; the rest is picked up next run
const MAX_SWEEPS = 3;      // after 3 re-sends, stop: the DLQ alarm has told a person
interface StaleTransfer {
  transactionId: string;
  createdAt: string;
  lastSweptAt?: string;    // absent if never swept
  sweepCount?: number;
}

export const handler = async (): Promise<void> => {
  const now = Date.now();
  const staleBefore = new Date(now - STALE_AFTER_SECONDS * 1000).toISOString();
  const resweepBefore = new Date(now - RESWEEP_AFTER_SECONDS * 1000).toISOString();
  const nowIso = new Date(now).toISOString();

  // 1. Find: query every shard of the sparse index
  const stale: StaleTransfer[] = [];
  for (let shard = 0; shard < OPEN_SHARD_COUNT && stale.length < MAX_PER_RUN; shard++) {
    stale.push(...await findStale(openShardKey(shard), staleBefore, resweepBefore, MAX_PER_RUN - stale.length));
  }

  // Transfers we gave up on stay in the index, but the query filters them out so they
  // can't use up the batch. Count them separately so a person still hears about them.
  let gaveUp = 0;
  for (let shard = 0; shard < OPEN_SHARD_COUNT; shard++) {
    gaveUp += await countGaveUp(openShardKey(shard), staleBefore);
  }
  if (gaveUp > 0) log('error', 'sweep_gave_up', { count: gaveUp, maxSweeps: MAX_SWEEPS });

  let requeued = 0, skipped = 0, failed = 0;
  for (const tx of stale) {

    // Safety net: the index is eventually consistent, so re-check what the query already filtered
    if ((tx.sweepCount ?? 0) >= MAX_SWEEPS) continue;

    // 2. Throttle: skip if re-sent less than RESWEEP_AFTER_SECONDS ago
    if (tx.lastSweptAt && tx.lastSweptAt >= resweepBefore) {
      skipped++;
      continue;
    }

    // 3. Send. If it fails, record nothing, so the next run retries it.
    try {
      await sqs.send(new SendMessageCommand({
        QueueUrl: QUEUE_URL,
        MessageBody: JSON.stringify({ transactionId: tx.transactionId }),
      }));
    } catch (err) {
      failed++;
      log('error', 'requeue_failed', { transactionId: tx.transactionId, error: (err as Error).name });
      continue;
    }

    // 4. Record the re-send (for the throttle and sweepCount)
    requeued++;
    const stillPending = await recordSweep(tx.transactionId, nowIso);
    log('info', 'requeued', {
      transactionId: tx.transactionId,
      ageSeconds: Math.round((now - Date.parse(tx.createdAt)) / 1000),
      stillPending,
    });
  }

  log('info', 'sweep_done', { found: stale.length, requeued, skipped, failed, gaveUp });
};

// Count open transfers in one shard that have used up their re-sends
async function countGaveUp(shardKey: string, staleBefore: string): Promise<number> {
    let count = 0;
    let startKey: Record<string, unknown> | undefined;
    do {
        const res = await ddb.send(new QueryCommand({
            TableName: TRANSACTIONS_TABLE,
            IndexName: INDEX_NAME,
            KeyConditionExpression: 'openShard = :shard AND createdAt < :staleBefore',
            FilterExpression: 'sweepCount >= :max',
            ExpressionAttributeValues: { ':shard': shardKey, ':staleBefore': staleBefore, ':max': MAX_SWEEPS },
            Select: 'COUNT',
            ExclusiveStartKey: startKey,
        }));
        count += res.Count ?? 0;
        startKey = res.LastEvaluatedKey;
    } while (startKey);
    return count;
}

// Query one shard for open transfers that are stale and still worth re-sending
async function findStale(shardKey: string, staleBefore: string, resweepBefore: string, limit: number): Promise<StaleTransfer[]> {
    const found: StaleTransfer[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
        const res = await ddb.send(new QueryCommand({
            TableName: TRANSACTIONS_TABLE,
            IndexName: INDEX_NAME,
            KeyConditionExpression: 'openShard = :shard AND createdAt < :staleBefore',
            // Filters apply after the read, so the loop below keeps paging until it has enough
            FilterExpression:
                '(attribute_not_exists(sweepCount) OR sweepCount < :max) AND ' +
                '(attribute_not_exists(lastSweptAt) OR lastSweptAt < :resweepBefore)',
            ExpressionAttributeValues: {
                ':shard': shardKey,
                ':staleBefore': staleBefore,
                ':resweepBefore': resweepBefore,
                ':max': MAX_SWEEPS,
            },
            ProjectionExpression: 'transactionId, createdAt, lastSweptAt, sweepCount',
            ExclusiveStartKey: startKey,
        }));
        found.push(...((res.Items ?? []) as StaleTransfer[]));
        startKey = res.LastEvaluatedKey;
    } while (startKey && found.length < limit);
    return found.slice(0, limit);
}

// Record that we re-sent it. Returns false if the transfer was no longer PENDING.
async function recordSweep(transactionId: string, nowIso: string): Promise<boolean> {
  try {
    await ddb.send(new UpdateCommand({
      TableName: TRANSACTIONS_TABLE,
      Key: { transactionId },
      UpdateExpression: 'SET lastSweptAt = :now, sweepCount = if_not_exists(sweepCount, :zero) + :one',
      ConditionExpression: '#s = :pending',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':now': nowIso, ':pending': 'PENDING', ':zero': 0, ':one': 1 },
    }));
    return true;
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) return false;   // settled meanwhile
    log('error', 'record_failed', { transactionId, error: (err as Error).name });
    return false;
  }
}

function log(level: 'info' | 'error', msg: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ level, msg, ...fields }));
}