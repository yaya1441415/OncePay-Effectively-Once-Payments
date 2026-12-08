# 0004: Put an SQS queue in front of Step Functions

## Status
Accepted, then amended (December 2026): the queue stayed, Step Functions was dropped. See Update below.

## Context
New transactions must start a Step Functions workflow.
EventBridge Pipes can start a workflow directly, without a queue. Alternatively, the Pipe can send to SQS, and a processor Lambda starts the workflow.

## Decision
Pipe → SQS → processor Lambda → Step Functions.

## Consequences
+ The queue buffers bursts, so traffic spikes don't overwhelm the workflow
+ A dead-letter queue and SQS redrive give a clear, tested way to handle and replay failures
+ Batch size, visibility timeout and partial batch responses give fine control over retries
+ Covers SQS event source mappings, which the DVA-C02 exam tests heavily
- One extra hop and one extra Lambda, adding a little latency and cost
- The processor must start workflows idempotently: the execution name is the transactionId, and ExecutionAlreadyExists is treated as success

## Update (December 2026)
The Step Functions workflow was never built. Settling a transfer turned out to be a single step: one DynamoDB `TransactWriteItems` that debits, credits, writes both ledger entries and marks the transfer `COMPLETED`, all or nothing. A workflow would have added a second place to track state without making anything safer.

The flow is now Pipe → SQS → processor Lambda, and the processor settles the transfer itself. Permanent failures (insufficient funds, missing account) mark the transfer `FAILED` instead of going to a compensation step.

Everything in this record about the queue still holds: it buffers bursts, the DLQ and redrive handle failures, and partial batch responses control retries. The last consequence no longer applies; idempotency comes from the `status = PENDING` condition on the settle transaction instead.
