# OncePay: effectively-once payments on AWS

[![CI](https://github.com/yaya1441415/OncePay-Effectively-Once-Payments/actions/workflows/ci.yml/badge.svg)](https://github.com/yaya1441415/OncePay-Effectively-Once-Payments/actions/workflows/ci.yml)

A serverless payments API that moves each transfer's money **once**, even when clients retry, queues deliver the same message twice, or a function crashes halfway. It also includes a read-only AI ops agent that diagnoses failed payments.

Built with AWS SAM and TypeScript, deployed to `ca-central-1`. This is a portfolio project: amounts are CAD, Stripe is used in test mode, and only a `dev` stage exists.

## Contents

- [The problem](#the-problem)
- [Architecture](#architecture)
- [How repeats are made harmless](#how-repeats-are-made-harmless)
- [Tested results](#tested-results)
- [AI ops agent](#ai-ops-agent)
- [API](#api)
- [Data model](#data-model)
- [Security](#security)
- [Operating it](#operating-it)
- [Getting started](#getting-started)
- [Testing](#testing)
- [CI/CD](#cicd)
- [Lessons learned](#lessons-learned)
- [Known limitations](#known-limitations)
- [Next steps](#next-steps)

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

![Data model](docs/images/OncePay-DynamoDB-data-model.png)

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
| Transfer stuck in `PENDING` (message lost) | A sweeper re-queues transfers older than 5 minutes (at most 3 times, at least 15 minutes apart) |
| Message keeps failing | Moved to a dead-letter queue after 5 receives, which raises an email alarm |
| Event delivered twice to notify | A claim / send / done record in `ProcessedEvents` |
| Event delivered twice to audit | S3 conditional create (`IfNoneMatch: *`) |
| Stripe sends a webhook twice | The credit only succeeds while the deposit isn't yet `CREDITED` |

Every guard is a **conditional write keyed on a business ID** (transfer, deposit, event), not on a delivery ID. The database rejects the second attempt itself, so correctness doesn't depend on the network, the queue or Stripe behaving.

"Effectively once" refers to the effect on balances and the ledger. Messages and events can still be delivered more than once. A notification can be sent twice if the function dies between sending and recording it; the sender is a log line standing in for a real provider, which should receive the event ID as its idempotency key.

## Tested results

All results below come from runs against the deployed `dev` stack. `check-invariants.ts` passed 6/6 after every test.

| Scenario | Result |
|---|---|
| 10 simultaneous $30 transfers from a $100 account | Only the affordable ones completed; no negative balance |
| 5 identical requests at once (same `Idempotency-Key`) | One transfer created |
| Extra copies of queue messages | Money moved once |
| Burst: 50 transfers at 5 per second | All settled, nothing new in the DLQ |
| One real settled event plus 3 copies | 1 notification recorded, 1 audit object (one S3 version) |
| Same deposit request sent twice | One Stripe PaymentIntent (`Idempotent-Replayed: true`) |
| Forged Stripe webhook | Rejected with `400` |
| Real Stripe test payment | Credited once |
| Same Stripe event delivered 5 times | Credited once |
| Queue message purged (lost) | Sweeper re-queued it 19 s after the transfer counted as stuck; settled 1.7 s later |
| Message sent to the DLQ | Alarm email in about 2 minutes, then an OK email after the queue was emptied |
| Permanent error: destination account deleted | Old code: 5 retries, DLQ, alarm. After the fix and a redrive: `FAILED` with `DESTINATION_ACCOUNT_NOT_FOUND` on the first delivery |

## AI ops agent

An agent that answers questions like *"why did transfer X fail?"* by investigating the system's data on its own, then returns a structured diagnosis.

![Agent architecture](docs/images/OncePay-agent-architecture.png)

**Design choices**

- **Amazon Bedrock, Converse API.** Called with IAM credentials; no API key to store.
- **No agent framework.** A ~120-line loop (`src/agent/loop.ts`), so every prompt, tool call and token is visible.
- **Read-only tools.** `get_transaction` and `get_account` read DynamoDB. Each trims its output and returns errors as data (`NOT_FOUND` is evidence, not a crash). The agent can suggest actions; it can't change anything.
- **AliasMap.** Real account IDs become `ACC_1`, `ACC_2` before anything reaches the model, and are translated back when the model asks for an account. Unknown aliases are refused.
- **Validated answers.** The model finishes by calling `submit_diagnosis`. The root cause must come from a fixed list, every piece of evidence must cite a tool that was actually called and say what it returned. One correction is allowed. The rules live in a pure module (`src/agent/diagnosis.ts`) with their own unit tests.
- **Redaction as a last line of defence.** Before any tool result reaches the model, anything shaped like an account ID, and any real ID already seen in the run, is replaced with its alias and logged as `agent_alias_leak`.
- **Limits.** At most 6 model calls per question; every run is logged with outcome, steps, tools, tokens and latency.

**First results** (Claude Haiku 4.5, three hand-picked questions, not yet an eval)

| Question | Diagnosis | Model calls | Model time |
|---|---|---|---|
| Why did a failed transfer fail? | `DESTINATION_ACCOUNT_NOT_FOUND` (correct) | 4 | 4.2 s |
| Is there a problem with a completed transfer? | `NO_PROBLEM` (correct) | 2 | 1.8 s |
| Why did an unknown transfer ID fail? | `TRANSACTION_NOT_FOUND` (correct) | 2 | 1.9 s |

Cost was about $0.005 to $0.013 per question. Run it with:

```powershell
. .\scripts\env.ps1
npx tsx scripts/ask.ts "Why did transaction <transactionId> fail?"
```

**Next:** a scenario-based eval suite, a prompt-injection test, prompt caching, more tools (ledger, DLQ, logs), and deploying the agent as a Lambda with its own read-only IAM role. Today it runs as a local script with the caller's AWS credentials.

## API

| Method and path | Auth | Notes |
|---|---|---|
| `POST /transactions` | Cognito access token | Header `Idempotency-Key` (8-128 of `A-Z a-z 0-9 _ -`). Body `{ fromAccountId, toAccountId, amountCents }`, 1 to 1,000,000 cents. Returns `202` |
| `GET /transactions/{id}` | Cognito access token | Owner only. Someone else's transfer returns `404` |
| `POST /deposits` | Cognito access token | Header `Idempotency-Key`. Body `{ accountId, amountCents }`, 100 to 1,000,000 cents. Creates a Stripe PaymentIntent and returns `201` |
| `POST /webhooks/stripe` | Stripe signature | HMAC check with a 5-minute tolerance. Only `payment_intent.succeeded` moves money |

A transfer ends as `COMPLETED` or `FAILED`. Failure reasons stored on the item: `INSUFFICIENT_FUNDS`, `SOURCE_ACCOUNT_NOT_FOUND`, `DESTINATION_ACCOUNT_NOT_FOUND`. A `FAILED` transfer is final: repeating the request with the same `Idempotency-Key` returns the same result, so a new attempt needs a new key.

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
- Deployments from GitHub use OIDC: no long-lived AWS keys are stored in GitHub.
- The AI agent never receives real account IDs, and its tools only read.

## Operating it

### Alarms

Every alarm emails the address in the `AlertEmail` parameter (through the `payments-dev-alerts` SNS topic).

| Alarm | Fires when | Why it matters |
|---|---|---|
| `transactions-dlq-not-empty` | A transfer message failed 5 times | Money is not moving for that transfer |
| `processor-failures` | 5 or more `message_failed` log lines in 5 minutes | Early warning, before messages reach the DLQ. The processor reports failures per message, so Lambda's own `Errors` metric stays at 0; a log metric filter counts them instead |
| `sweeper-gave-up` | A `sweep_gave_up` log line | A transfer stayed `PENDING` through 3 re-sends and needs a person |
| `api-5xx` | The API returned a server error | Something on our side failed, not a bad request |

### Logs and traces

- **Logs:** every function writes one JSON line per event, shaped `{ level, msg, ...fields }`, to the `/aws/lambda/payments-dev` log group (14-day retention). Find every error across the system with CloudWatch Logs Insights:

  ```
  filter level = "error" | stats count() by msg
  ```

- **Traces:** X-Ray tracing is on for the API and every function, so one request can be followed from API Gateway through Lambda to DynamoDB and SQS.

### When the DLQ alarm fires

1. **Look at what's there** without removing it:

   ```powershell
   aws sqs receive-message --queue-url $DLQ --visibility-timeout 0 --max-number-of-messages 10
   ```

2. **Find the cause.** Look up the transfer (`GET /transactions/{id}` or the agent) and the processor logs. A message lands in the DLQ only after 5 failed deliveries, so the cause is usually a bug or a permanent error the code didn't classify.
3. **Fix and deploy** the cause.
4. **Redrive** the messages back to the main queue:

   ```powershell
   aws sqs start-message-move-task --source-arn <TransactionsDLQ ARN>
   ```

**Why a redrive is safe:** the processor only settles a transfer whose status is still `PENDING`. A transfer that was already settled turns its replayed message into a no-op, so redriving can't move money twice.

### Transfers stuck in PENDING

The sweeper re-queues them automatically. If it gives up after 3 attempts, it logs `sweep_gave_up`, the `sweeper-gave-up` alarm fires, and the transfer needs a human.

## Getting started

Commands are PowerShell.

### Prerequisites

Node.js 22 or later, the AWS CLI with credentials, the AWS SAM CLI and esbuild. A Stripe test account is needed only for deposits. Amazon Bedrock model access is needed only for the AI agent.

### Deploy

```powershell
npm install
cd src; npm install; cd ..
sam build
sam deploy --guided --stack-name payments-dev --region ca-central-1 --parameter-overrides AlertEmail=you@example.com
```

Confirm the SNS subscription email to receive alarms.

> On Windows, if the project is inside OneDrive, `sam build` can fail with `Access is denied` or `EBUSY`. Use `sam build --build-in-source`, run `attrib -R` on the folders under `src`, or move the project outside OneDrive.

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

### Set up the AI agent (optional)

1. In the Bedrock console (`ca-central-1`), submit Anthropic's one-time use-case form.
2. Accept the model agreement (`aws bedrock list-foundation-model-agreement-offers`, then `create-foundation-model-agreement`).
3. Set the model if you don't want the default: `$env:AGENT_MODEL_ID = "us.anthropic.claude-haiku-4-5-20251001-v1:0"`.

## Testing

### Unit tests (no AWS needed)

```powershell
npm test
```

37 tests, run in about a second and on every push in CI. They cover the logic that decides things, pulled out of the code that talks to AWS:

| Module | What is tested |
|---|---|
| `src/agent/aliases.ts` | Aliases are stable and unique, unknown aliases resolve to nothing, `reset()` forgets everything, and redaction catches every real account ID without breaking the JSON |
| `src/agent/diagnosis.ts` | Every rule of a valid diagnosis, including evidence that cites a tool never called or says nothing |
| `src/agent/tools/age.ts` | Age in whole seconds; an unreadable date is unknown (`null`), not 0; a future date counts as 0 |

### Integration tests and concurrency scripts

These run against a deployed stack. Load the environment first with `. .\scripts\env.ps1`.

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
| `try-get-transaction.ts` | The agent's tools return the right result for every path (found, failed, not found, invalid, unknown alias) |
| `ask.ts` | Runs one agent investigation end to end |

`check-invariants.ts` checks that:

1. the ledger sums to zero
2. all balances sum to zero
3. no customer balance is negative
4. nothing has been `PENDING` for more than 5 minutes
5. each balance equals the sum of its ledger entries
6. each transaction's entries sum to zero

## CI/CD

[GitHub Actions](.github/workflows/ci.yml) has two jobs:

- **check** (every push and pull request): installs dependencies, type-checks with `tsc --noEmit` (esbuild doesn't type-check), runs the unit tests, lints the template with `sam validate --lint` and runs `sam build`.
- **deploy** (pushes to `main`, after `check`): signs in to AWS with OIDC and runs `sam deploy`.

[github-oidc.yaml](github-oidc.yaml) defines the deploy role. It trusts only this repository's `main` branch, can only change the `payments-dev` stack, and passes a separate execution role to CloudFormation. The trust uses GitHub's immutable subject claim, which includes the numeric owner and repository IDs: a deleted repository recreated under the same name could not deploy. The integration tests are not run in CI.

## Project layout

```
src/api/          create-transaction, get-transaction, create-deposit, stripe-webhook
src/processor/    settles transfers
src/sweeper/      re-queues stuck transfers
src/consumers/    notify, audit
src/shared/       ID, shard and hash helpers; requireEnv, log, namedError
src/agent/        AI ops agent: loop, tool registry, diagnosis rules, system prompt, AliasMap, tools/
scripts/          seeding, concurrency tests, invariant checker, agent scripts
tests/unit/       unit tests, no AWS needed
tests/integration/ API tests against a deployed stack
docs/             architecture decision records, images
template.yaml     all application infrastructure
github-oidc.yaml  CI deploy roles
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

## Lessons learned

- **A successful deploy doesn't prove the code loads.** A missing bundled file deployed cleanly and failed only at runtime.
- **esbuild doesn't type-check.** That's why `tsc --noEmit` runs in CI.
- **Deduplicate on the business ID, not the delivery ID.** Stripe events, queue messages and retries all carry different IDs for the same business action.
- **A dual write is acceptable when the source of truth survives and the action is idempotent.** The sweeper sends first and records second; a failure between them only causes a harmless re-send.
- **One-character typos in shared strings are real bugs.** A wrong header name led to shared constants.
- **For an AI agent, move exact work into code.** The tools compute ages and validate IDs; the model only compares values and decides what to look at next.
- **Code that is hard to test is pointing at a design problem.** The diagnosis rules couldn't be tested while they shared a file with code that needed AWS settings at import. Moving them into a pure module made them testable, and the first test run found a real gap: evidence with an empty finding was accepted.
- **A green deploy doesn't prove the system works.** The first successful deploy subscribed a placeholder email to the alerts topic, so no alarm would have reached anyone. Check the outcome, not only the pipeline.
- **A missing CI secret doesn't fail loudly.** It becomes an empty string, and the error appears somewhere else.

## Known limitations

- A transfer the sweeper gives up on stays `PENDING`; it raises an alarm, but a person has to resolve it.
- The consumer failure queues (notify, audit) have no alarm.
- `sys-stripe-clearing` is a single item updated by every deposit, so it would become a hot spot at high volume.
- Unit tests cover the agent's logic. The processor's failure-reason decision and the Stripe signature check are covered only by the integration tests and scripts, and CI doesn't run those.
- The AI agent has been checked on three questions, not on an eval suite, and runs locally with the caller's credentials rather than as a deployed function.
- CloudFormation's execution role for CI deploys has `AdministratorAccess`. The deploy role GitHub assumes is narrow, but the role it hands to CloudFormation is not.
- Deleting the stack deletes its data. Locked audit objects can't be removed until their retention ends.

## Next steps

### Next: harden what exists

These close the gaps listed above, in order of value:

1. **Agent eval suite:** 10-15 scenarios with known answers, including a prompt-injection case, with accuracy, steps and cost per run.
2. **Unit tests for the processor and webhook:** pull the failure-reason mapping and the signature check into pure functions, as was done for the agent.
3. **Deploy the agent as a Lambda** with a read-only IAM role, a timeout and a per-run deadline.
4. **Scope the CloudFormation execution role** down to the services in the template.
5. **A dashboard:** transfers per minute, failure reasons, DLQ depth, time spent `PENDING`.
6. **Alarms on the consumer failure queues.**
7. **Run the integration tests in CI** against the dev stack after each deploy, as a smoke test.

### Later: new capabilities

Features that would make OncePay closer to a real payments service:

| Feature | What it involves |
|---|---|
| **Refunds and reversals** | A new transfer type that moves money back, linked to the original. Must be idempotent too, and never refund more than was sent |
| **Withdrawals** | Paying money out through Stripe, the mirror of deposits, with a pending state until Stripe confirms |
| **Real notifications** | Replace the log line with Amazon SES email, passing the event ID as the provider's idempotency key |
| **Agent: more tools** | Read the ledger, the DLQ and the logs, so the agent can explain stuck transfers and DLQ messages, not only failed ones |
| **Agent: safe actions** | Let the agent propose a redrive or a retry that a person approves with one click, instead of only suggesting it in text |
| **A production stage** | A separate AWS account for `prod`, with retention and deletion protection on the data, and a manual approval step before deploying |
| **Load testing** | Measure throughput and find the first bottleneck (likely the `sys-stripe-clearing` item or the hot account) |
| **Multiple currencies** | Accounts in more than one currency, with conversions recorded as separate ledger entries |
