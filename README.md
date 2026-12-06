# OncePay: effectively-once payments on AWS

A serverless payments API that moves each transfer's money **once**, even when clients retry, queues deliver the same message twice, or a function crashes halfway.

Built with AWS SAM and TypeScript, deployed to `ca-central-1`. This is a portfolio project: amounts are CAD, Stripe is used in test mode, and only a `dev` stage exists.

## The problem

In a distributed system, "exactly once" delivery isn't available. A client that gets no answer retries. A queue may deliver a message again. A function can die after doing the work but before saying so. In a payment system, each of these can move money twice.

OncePay accepts that work will be repeated and makes repeating it harmless.

## Architecture

```mermaid
flowchart TD
    C[Client] -->|POST /transactions, GET /transactions/id| API[API Gateway + Cognito]
    C -->|POST /deposits| API
    S[Stripe] -->|POST /webhooks/stripe| API
    API --> CT[Create / Get Lambdas]
    CT --> T[(Transactions)]
    T -->|stream| OP[Outbox Pipe]
    OP --> Q[SQS queue]
    Q -->|5 failed receives| DLQ[Dead-letter queue]
    DLQ --> AL[CloudWatch alarm + SNS email]
    Q --> P[Processor Lambda]
    SW[Sweeper, every 10 min] -->|re-queue stale PENDING| Q
    P -->|one DynamoDB transaction| M[(Accounts + Ledger + status)]
    T -->|stream| SP[Settled Pipe]
    SP --> EB[EventBridge bus]
    EB --> N[Notify Lambda]
    EB --> A[Audit Lambda]
    EB --> L[Debug log group]
    N --> PE[(ProcessedEvents)]
    A --> S3[(S3 with Object Lock)]
    API --> DF[Deposit / Webhook Lambdas]
    DF --> D[(Deposits)]
    DF -->|webhook credit| M
```

### Life of a transfer

1. **Accept.** The API validates the request and saves the transfer as `PENDING` with one conditional write. It answers `202`; no money has moved yet.
2. **Queue.** A DynamoDB Stream and EventBridge Pipe forward new `PENDING` items to SQS (outbox pattern), so the API never has to write to two places.
3. **Settle.** The processor runs one `TransactWriteItems`: debit, credit, two ledger entries and the status change. All succeed or none do.
4. **Announce.** A second Pipe publishes `TransferSettled` to a custom event bus. Notification and audit consumers handle it independently.

## How repeats are made harmless

| What goes wrong | Protection |
|---|---|
| Client retries a request | `transactionId = SHA-256(userId, Idempotency-Key)` plus a conditional write. The original answer is returned with `Idempotent-Replayed: true` |
| Same key reused with a different body | A stored payload hash; the API answers `422` |
| Message delivered twice, or two processors race | The transaction only succeeds while the status is still `PENDING` |
| Many transfers drain one account at once | The debit is conditional on `balanceCents >= amount` |
| Processor crashes after settling | The status change is part of the same transaction, so redelivery does nothing |
| Transfer stuck in `PENDING` | A sweeper re-queues transfers older than 5 minutes (at most 3 times, at least 15 minutes apart) |
| Message keeps failing | Moved to a dead-letter queue after 5 receives, which raises an email alarm |
| Event delivered twice to notify | A claim / send / done record in `ProcessedEvents` |
| Event delivered twice to audit | S3 conditional create (`IfNoneMatch: *`) |
| Stripe sends a webhook twice | The credit only succeeds while the deposit isn't yet `CREDITED` |

"Effectively once" refers to the effect on balances and the ledger. Messages and events can still be delivered more than once. A notification can be sent twice if the function dies between sending and recording it; the sender is a log line standing in for a real provider, which should receive the event ID as its idempotency key.

## API

| Method and path | Auth | Notes |
|---|---|---|
| `POST /transactions` | Cognito access token | Header `Idempotency-Key` (8-128 of `A-Z a-z 0-9 _ -`). Body `{ fromAccountId, toAccountId, amountCents }`, 1 to 1,000,000 cents. Returns `202` |
| `GET /transactions/{id}` | Cognito access token | Owner only. Someone else's transfer returns `404` |
| `POST /deposits` | Cognito access token | Header `Idempotency-Key`. Body `{ accountId, amountCents }`, 100 to 1,000,000 cents. Creates a Stripe PaymentIntent and returns `201` |
| `POST /webhooks/stripe` | Stripe signature | HMAC check with a 5-minute tolerance. Only `payment_intent.succeeded` moves money |

A transfer ends as `COMPLETED` or `FAILED`. Failure reasons stored on the item: `INSUFFICIENT_FUNDS`, `SOURCE_ACCOUNT_NOT_FOUND`, `DESTINATION_ACCOUNT_NOT_FOUND`.

The API is throttled to 20 requests per second with a burst of 40. Only an administrator can create users.

## Data model

| Table | Key | Purpose |
|---|---|---|
| Transactions | `transactionId` | Transfers and their status. Sparse, 10-shard `OpenTransactions` index for open ones |
| Accounts | `accountId` | Balances in integer cents. `ByOwner` index |
| Ledger | `transactionId`, `entryId` | Signed double-entry records. `ByAccount` index |
| Deposits | `depositId` | Card deposits and their status |
| ProcessedEvents | `eventId` | Consumer deduplication, with TTL |

Money entering the system is balanced by system accounts (`sys-opening-balances`, `sys-stripe-clearing`), so the whole ledger always sums to zero.

## Security

- Tables, the transfer queue and its DLQ, the audit bucket and the Stripe secrets are encrypted with a customer-managed KMS key.
- Each Lambda has its own IAM policy limited to the actions it needs.
- Stripe keys live in Secrets Manager and are set by hand, never committed.
- The audit bucket blocks public access, refuses unencrypted connections and uses Object Lock in compliance mode (1 day in dev).

## Getting started

Commands are PowerShell.

### Prerequisites

Node.js 22 or later, the AWS CLI with credentials, the AWS SAM CLI and esbuild. A Stripe test account is needed only for deposits.

### Deploy

```powershell
npm install
cd src; npm install; cd ..
sam build
sam deploy --guided --stack-name payments-dev --region ca-central-1 --parameter-overrides AlertEmail=you@example.com
```

Confirm the SNS subscription email to receive alarms.

> On Windows, if the project is inside OneDrive, `sam build` can fail with `Access is denied`. Run `attrib -R` on the folders under `src`, or move the project outside OneDrive.

### Create a test user and accounts

```powershell
$out = (aws cloudformation describe-stacks --stack-name payments-dev --region ca-central-1 --output json | ConvertFrom-Json).Stacks[0].Outputs
$POOL_ID = ($out | Where-Object OutputKey -eq 'UserPoolId').OutputValue
$EMAIL = 'you@example.com'
$pw = [System.Net.NetworkCredential]::new('', (Read-Host 'New password' -AsSecureString)).Password

aws cognito-idp admin-create-user --region ca-central-1 --user-pool-id $POOL_ID --username $EMAIL --user-attributes Name=email,Value=$EMAIL Name=email_verified,Value=true --message-action SUPPRESS
aws cognito-idp admin-set-user-password --region ca-central-1 --user-pool-id $POOL_ID --username $EMAIL --password $pw --permanent

. .\scripts\env.ps1    # loads stack values and asks for the email and password
npx tsx scripts/seed-accounts.ts $ACCOUNTS $LEDGER $SUB
```

This creates a checking account ($1,000) and a savings account ($500).

### Set up Stripe deposits (optional)

1. Store your test API key (`sk_test_...`) in the `StripeApiKeySecret` secret.
2. In Stripe, add a webhook for `payment_intent.succeeded` pointing at the `StripeWebhookUrl` stack output.
3. Store its signing secret (`whsec_...`) in the `StripeWebhookSecret` secret.
4. Create the clearing account once:

```powershell
@'
{"accountId":{"S":"sys-stripe-clearing"},"balanceCents":{"N":"0"},"accountType":{"S":"system"},"currency":{"S":"CAD"}}
'@ | Set-Content -Encoding ascii clearing.json
aws dynamodb put-item --region ca-central-1 --table-name $ACCOUNTS --item file://clearing.json --condition-expression "attribute_not_exists(accountId)"
Remove-Item clearing.json
```

## Testing

All tests run against a deployed stack. Load the environment first with `. .\scripts\env.ps1`.

```powershell
npx tsx --test tests/integration/api.test.ts
```

Each concurrency script needs its own fresh pair of accounts, selected by a label:

```powershell
npx tsx scripts/seed-accounts.ts $ACCOUNTS $LEDGER $SUB race1
npx tsx scripts/race-double-spend.ts race1
```

| Script | What it proves |
|---|---|
| `race-double-spend.ts` | 10 simultaneous transfers of $30 from $100: only the affordable ones complete |
| `race-idempotency.ts` | 5 identical requests at once create one transfer |
| `race-duplicate-delivery.ts` | Extra copies of queue messages move money once |
| `burst.ts` | 50 transfers at 5 per second all settle, with nothing new in the DLQ |
| `check-invariants.ts` | The data is consistent (below) |

`check-invariants.ts` checks that:

1. the ledger sums to zero
2. all balances sum to zero
3. no customer balance is negative
4. nothing has been `PENDING` for more than 5 minutes
5. each balance equals the sum of its ledger entries
6. each transaction's entries sum to zero

## CI

[GitHub Actions](.github/workflows/ci.yml) installs dependencies, type-checks, lints the template and runs `sam build`. It does not run the tests above or deploy. [github-oidc.yaml](github-oidc.yaml) defines roles for keyless deployment from `main`; no deploy job uses them yet.

## Project layout

```
src/api/          create-transaction, get-transaction, create-deposit, stripe-webhook
src/processor/    settles transfers
src/sweeper/      re-queues stuck transfers
src/consumers/    notify, audit
src/shared/       ID, shard and hash helpers
scripts/          seeding, concurrency tests, invariant checker
tests/            API integration tests
docs/adr/         architecture decision records
template.yaml     all application infrastructure
```

## Design decisions

| ADR | Decision |
|---|---|
| [0001](docs/adr/0001-sam-over-cdk.md) | SAM over CDK |
| [0002](docs/adr/0002-no-vpc.md) | Lambdas run outside a VPC |
| [0003](docs/adr/0003-outbox-with-streams-and-pipes.md) | Outbox with Streams and Pipes |
| [0004](docs/adr/0004-sqs-before-step-functions.md) | SQS before Step Functions |
| [0005](docs/adr/0005-money-as-integer-cents.md) | Money as integer cents |
| [0006](docs/adr/0006-separate-tables.md) | One table per kind of data |
| [0007](docs/adr/0007-one-idempotency-mechanism.md) | One idempotency mechanism for the API |
| [0008](docs/adr/0008-signed-ledger-with-system-accounts.md) | Signed double-entry ledger with system accounts |
| [0009](docs/adr/0009-no-deletion-policy-in-dev.md) | No retention policies in dev |
| [0010](docs/adr/0010-sharded-sparse-open-transactions-index.md) | Sharded, sparse open-transactions index |
| [0011](docs/adr/0011-kms-key-policy.md) | KMS key policy (proposed) |
| [0012](docs/adr/0012-insufficient-funds-decided-in-ledger-step.md) | Insufficient funds is decided in the ledger step |

Some records describe plans that differ from the current code: there is no Step Functions workflow (the processor settles directly, and refused transfers are `FAILED`), and the tighter KMS key policy in 0011 has not been applied.

## Known limitations

- A repeated `POST /deposits` does not reuse the saved PaymentIntent ID because of a field-name mismatch. It relies on Stripe's idempotency key, which expires.
- A transfer the sweeper gives up on stays `PENDING` and is only logged.
- Only the transfer DLQ has an alarm; the consumer failure queues do not.
- `sys-stripe-clearing` is a single item updated by every deposit, so it would become a hot spot at high volume.
- There are no unit tests, and the CI pipeline doesn't run the integration tests.
- Deleting the stack deletes its data. Locked audit objects can't be removed until their retention ends.
