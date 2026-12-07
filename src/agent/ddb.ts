import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

// One DynamoDB client for every agent tool: one connection setup, reused
export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
