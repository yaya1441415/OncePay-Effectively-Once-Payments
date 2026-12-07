import type { ToolSpecification, ToolConfiguration } from '@aws-sdk/client-bedrock-runtime';
import { AliasMap } from './aliases';
import { getAccount } from './tools/getAccount';
import { get_transaction } from './tools/getTransaction';
import { error } from 'node:console';

/**
 * describe each tool to th emodel (name, description, input schema)
 * Map each tool name to the code that run it.
 * Validate the final answer
 * Build the toolConfig object that converse expects
 * 
 */

//------------- shared types

export type RunContext = {
    aliases: AliasMap;
    calledTools: Set<string>;
}

type DataTool = {
    kind: 'data';
    spec: ToolSpecification;
    run: (input: unknown, ctx: RunContext) => Promise<object>;
};

type FinalTool = {
    kind: 'final';
    spec: ToolSpecification;
    validate: (input: unknown, ctx: RunContext) => ValidationResult;
};

type RegisteredTool = DataTool | FinalTool

function stringField(input: unknown, field: string): string | undefined {
    if (typeof input !== 'object' || input === null) return undefined;
    const value = (input as Record<string, unknown>)[field];
    return typeof value === 'string' ? value : undefined;
}

function missingField(field: string) {
    return {error : 'INVALID_INPUT', message: `Input must include "${field}" as a string.`}
}

// ----------------- the final answer 
export const ROOT_CAUSES = [
    'DESTINATION_ACCOUNT_NOT_FOUND',
    'SOURCE_ACCOUNT_NOT_FOUND',
    'INSUFFICIENT_FUNDS',
    'STUCK_PENDING',
    'SWEEPER_GAVE_UP',
    'TRANSACTION_NOT_FOUND',
    'NO_PROBLEM',
    'UNKNOWN',
] as const;


const CONFIDENCE = ['high', 'medium', 'low'] as const;


export type Diagnosis = {
    root_cause: (typeof ROOT_CAUSES)[number];
    summary: string;
    evidence: { tool: string; finding: string }[];
    suggested_action: string;
    confidence: (typeof CONFIDENCE)[number];
};

type ValidationResult =
  | { ok: true; diagnosis: Diagnosis }
  | { ok: false; reason: string };


function validateDiagnosis(input: unknown, ctx: RunContext): ValidationResult {
    const d = input as Partial<Diagnosis>;
    if(!d || typeof d !== 'object') return {ok: false, reason:'Input must be an object.'}

    if(!ROOT_CAUSES.includes(d.root_cause as Diagnosis['root_cause'])) 
        return { ok: false, reason: `root_cause must be one of: ${ROOT_CAUSES.join(', ')}.` };

    if (typeof d.summary !== 'string' || d.summary.length === 0)
        return { ok: false, reason: 'summary must be a non-empty string.' };

    if (!Array.isArray(d.evidence) || d.evidence.length === 0)
        return { ok: false, reason: 'evidence must list at least one finding.' };

    for (const e of d.evidence) {
        if(typeof e?.tool !== 'string' || typeof e?.finding !== 'string')
            return {ok: false, reason: 'Each evidence item needs "tool" and "finding" strings.' };

        if(!ctx.calledTools.has(e.tool))
            return {ok: false, reason: `evidence cites ${e.tool}, which was not called in this investigation.` };
    }

    if (typeof d.suggested_action !== 'string' || d.suggested_action.length === 0)
        return {ok: false, reason: 'suggested_action must be a non-empty string.'};

    if(!CONFIDENCE.includes(d.confidence as Diagnosis['confidence']))
        return {ok: false, reason: 'confidence must be high, medium or low.'};

    return {ok: true, diagnosis: d as Diagnosis};
}

//the registry
export const registry: Record<string, RegisteredTool> = {
    get_transaction : {
        kind: 'data',
        spec: {
            name: 'get_transaction',
            description:
                'Get the current state of one transfer by its transactionId (64 lowercase hex characters). ' +
                'Use this first for any question about a specific transfer. Returns status (PENDING, COMPLETED or FAILED), ' +
                'failureReason if FAILED, amountCents, fromAccount and toAccount as aliases such as ACC_1, ' +
                'ageSeconds since creation, .ageSeconds since creation (null if the creation time is unreadable' +
                'then do not conclude STUCK_PENDING from age), and sweepCount (times the sweeper re-queued it)' +
                'Returns error NOT_FOUND if no such transfer exists.',
            inputSchema: {
                json: {
                    type: 'object',
                    properties: {
                        transactionId: { type: 'string', description: '64 lowercase hex characters' },
                    },
                    required: ['transactionId'],
                },
            },
        },
        run: async (input, ctx) => {
            const id = stringField(input, 'transactionId');
            if (id === undefined) return missingField('transactionId')
            return get_transaction(id, ctx.aliases);
        },
    },
    get_account: {
        kind: 'data',
        spec: {
            name: 'get_account',
            description:
                'Get one account by reference. accountRef must be an alias such as ACC_1 exactly as returned by another tool, ' +
                'or a system account ID starting with sys-. Returns accountType (customer or system), balanceCents and currency. ' +
                'Returns error NOT_FOUND if the account does not exist, which is evidence for DESTINATION_ACCOUNT_NOT_FOUND ' +
                'or SOURCE_ACCOUNT_NOT_FOUND. Never invent aliases.',
            inputSchema: {
                json: {
                    type: 'object',
                    properties: {
                        accountRef: { type: 'string', description: 'Alias like ACC_1, or a sys- account ID' },
                    },
                    required: ['accountRef'],
                },
            },
        },
    
        run: async (input, ctx) => {
            const ref = stringField(input, 'accountRef');
            if (ref === undefined) return missingField('accountRef');
            return getAccount(ref, ctx.aliases);
        },
    },
    submit_diagnosis: {
        kind: 'final',
        spec: {
            name: 'submit_diagnosis',
            description:
                'Submit your final diagnosis. Call this exactly once, when you have enough evidence, to end the investigation. ' +
                'Every evidence item must name a tool you actually called and what it returned. ' +
                'Use root_cause UNKNOWN if the evidence does not support any specific cause.',
            inputSchema: {
                json: {
                    type: 'object',
                    properties: {
                        root_cause: { type: 'string', enum: [...ROOT_CAUSES] },
                        summary: { type: 'string', description: '1-2 sentences' },
                        evidence: {
                            type: 'array',
                            items: {
                                    type: 'object',
                                    properties: {
                                    tool: { type: 'string' },
                                    finding: { type: 'string' },
                                },
                                required: ['tool', 'finding'],
                            },
                        },
                        suggested_action: { type: 'string' },
                        confidence: { type: 'string', enum: [...CONFIDENCE] },
                    },
                    required: ['root_cause', 'summary', 'evidence', 'suggested_action', 'confidence'],
                },
            },
        },
        validate: validateDiagnosis,
    },
}


export function buildToolConfig(): ToolConfiguration {
    return {
        tools: Object.values(registry).map((t) => ({ toolSpec: t.spec })),
        toolChoice: { any: {} },
    };
}