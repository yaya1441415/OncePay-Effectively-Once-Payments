import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";
import {
  DynamoDBClient,
  TransactionCanceledException,
} from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const secrets = new SecretsManagerClient({});

const DEPOSITS_TABLE = process.env.DEPOSITS_TABLE!;
const ACCOUNTS_TABLE = process.env.ACCOUNTS_TABLE!;
const LEDGER_TABLE = process.env.LEDGER_TABLE!;
const WEBHOOK_SECRET_ARN = process.env.STRIPE_WEBHOOK_SECRET_ARN!;
const CLEARING_ACCOUNT_ID = process.env.CLEARING_ACCOUNT_ID!;

const TOLERANCE_SECONDS = 300; // reject signed calls older than 5 minutes
const CURRENCY = "cad";
const MARK_CREDITED = 4; // index of the deposit update in the transaction

interface StripeEvent {
  id: string;
  type: string;
  data?: {
    object?: {
      id?: string;
      amount_received?: number;
      currency?: string;
      metadata?: Record<string, string>;
    };
  };
}

export const handler = async (
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> => {
  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body ?? "", "base64").toString("utf8")
    : (event.body ?? "");
  const secret = await getWebhookSecret();
  if (!verifySignature(rawBody, header(event, "stripe-signature"), secret)) {
    log("warn", "signature_rejected", {
      sourceIp: event.requestContext?.identity?.sourceIp,
    });
    return reply(400, { message: "Invalid signature" });
  }

  //Parse only after signature passed.
  let stripeEvent: StripeEvent;
  try {
    stripeEvent = JSON.parse(rawBody);
  } catch {
    return reply(400, { message: "Invalid JSON" });
  }

  // 2. Only one event type moves money
  if (stripeEvent.type !== "payment_intent.succeeded") {
    log("info", "event_ignored", {
      eventId: stripeEvent.id,
      type: stripeEvent.type,
    });
    return reply(200, { received: true });
  }

  // 3. Find the deposit
  const pi = stripeEvent.data?.object;
  const depositId = pi?.metadata?.depositId;
  if (!pi?.id || !depositId) {
    log("error", "missing_deposit_reference", { eventId: stripeEvent.id });
    return reply(200, { received: true });
  }

  const { Item: deposit } = await ddb.send(
    new GetCommand({
      TableName: DEPOSITS_TABLE,
      Key: { depositId },
      ConsistentRead: true,
    }),
  );

  if (!deposit) {
    log("error", "deposit_not_found", { eventId: stripeEvent.id, depositId });
    return reply(200, { received: true });
  }
  if (deposit.status === "CREDITED") {
    log("info", "already_credited", {
      eventId: stripeEvent.id,
      depositId,
      caughtBy: "read",
    });
    return reply(200, { received: true });
  }

  //4 the event must match what we saved.
  const problems: string[] = [];
  if (pi.amount_received !== deposit.amountCents) problems.push("amount");
  if (pi.currency !== CURRENCY) problems.push("currency");
  if (pi.metadata?.accountId !== deposit.accountId) problems.push("accountId");
  if (deposit.paymentIntentId && deposit.paymentIntentId !== pi.id)
    problems.push("paymentIntentId");
  if (problems.length > 0) {
    log("error", "deposit_mismatch", {
      eventId: stripeEvent.id,
      depositId,
      problems,
    });
    return reply(200, { received: true });
  }

  // Atomic credit: all 5 writes or none.
  const amount = deposit.amountCents as number;
  const accountId = deposit.accountId as string;
  const ledgerTxId = `deposit#${depositId}`;
  const now = new Date().toISOString();

  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              // 0. clearing account −amount
              TableName: ACCOUNTS_TABLE,
              Key: { accountId: CLEARING_ACCOUNT_ID },
              UpdateExpression: "SET balanceCents = balanceCents - :amt",
              ConditionExpression: "attribute_exists(accountId)",
              ExpressionAttributeValues: { ":amt": amount },
            },
          },
          {
            Update: {
              TableName: ACCOUNTS_TABLE,
              Key: { accountId },
              UpdateExpression: "SET balanceCents = balanceCents + :amt",
              ConditionExpression: "attribute_exists(accountId)",
              ExpressionAttributeValues: { ":amt": amount },
            },
          },
          {
            Put: {
              TableName: LEDGER_TABLE,
              Item: {
                transactionId: ledgerTxId,
                entryId: `DEBIT#${CLEARING_ACCOUNT_ID}`,
                accountId: CLEARING_ACCOUNT_ID,
                amountCents: -amount,
                currency: "CAD",
                postedAt: now,
              },
              ConditionExpression: "attribute_not_exists(entryId)",
            },
          },
          {
            Put: {
              TableName: LEDGER_TABLE,
              Item: {
                transactionId: ledgerTxId,
                entryId: `CREDIT#${accountId}`,
                accountId,
                amountCents: amount,
                currency: "CAD",
                postedAt: now,
              },
              ConditionExpression: "attribute_not_exists(entryId)",
            },
          },
          {
            Update: {
              TableName: DEPOSITS_TABLE,
              Key: { depositId },
              UpdateExpression:
                "SET #s = :credited, creditedAt = :now, stripeEventId = :evt, paymentIntentId = :pi",
              ConditionExpression: "#s IN (:created, :awaiting)",
              ExpressionAttributeNames: { "#s": "status" },
              ExpressionAttributeValues: {
                ":credited": "CREDITED",
                ":created": "CREATED",
                ":awaiting": "AWAITING_PAYMENT",
                ":now": now,
                ":evt": stripeEvent.id,
                ":pi": pi.id,
              },
            },
          },
        ],
      }),
    );
  } catch (err) {
    if (err instanceof TransactionCanceledException) {
      const codes = err.CancellationReasons?.map((r) => r.Code ?? "None") ?? [];
      if (codes[MARK_CREDITED] === "ConditionalCheckFailed") {
        log("info", "already_credited", {
          eventId: stripeEvent.id,
          depositId,
          caughtBy: "condition",
        });
        return reply(200, { received: true });
      }
      log("error", "credit_cancelled", {
        eventId: stripeEvent.id,
        depositId,
        codes,
      });
    } else {
      log("error", "credit_failed", {
        eventId: stripeEvent.id,
        depositId,
        error: (err as Error).name,
      });
    }
    return reply(500, { message: "Temporary failure, retry later" }); // Stripe will retry
  }
  log("info", "deposit_credited", {
    eventId: stripeEvent.id,
    depositId,
    accountId,
    amount,
  });
  return reply(200, { received: true });
};

//Helpers
let secretPromise: Promise<string> | undefined;
function getWebhookSecret(): Promise<string> {
  if (!secretPromise) {
    secretPromise = secrets
      .send(new GetSecretValueCommand({ SecretId: WEBHOOK_SECRET_ARN }))
      .then((r) => {
        const value = r.SecretString ?? "";
        if (!value.startsWith("whsec_"))
          throw new Error("Webhook secret is not set");
        return value;
      });
    secretPromise.catch(() => {
      secretPromise = undefined;
    }); //try again on the next
  }
  return secretPromise;
}

function header(event: APIGatewayProxyEvent, name: string): string | undefined {
  const found = Object.entries(event.headers ?? {}).find(
    ([k]) => k.toLowerCase() === name,
  );
  return found?.[1] ?? undefined;
}

function reply(statusCode: number, body: unknown): APIGatewayProxyResult {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify(body),
  };
}

function log(
  level: "info" | "warn" | "error",
  msg: string,
  fields: Record<string, unknown>,
): void {
  console.log(JSON.stringify({ level, msg, ...fields }));
}

function verifySignature(
  rawBody: string,
  sigHeader: string | undefined,
  secret: string,
): boolean {
  if (!sigHeader) return false;

  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of sigHeader.split(",")) {
    const [k, v] = part.trim().split("=", 2);
    if (k === "t") timestamp = Number(v);
    else if (k === "v1" && v) signatures.push(v);
  }
  if (!timestamp || !Number.isFinite(timestamp) || signatures.length === 0)
    return false;

  const age = Math.abs(Math.floor(Date.now() / 1000) - timestamp);
  if (age > TOLERANCE_SECONDS) return false;

  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest();
  return signatures.some((sig) => {
    const received = Buffer.from(sig, "hex");
    return (
      received.length === expected.length && timingSafeEqual(received, expected)
    );
  });
}
