import { AliasMap, ACCOUNT_ID_PATTERN  } from "./aliases";
import {
  BedrockRuntimeClient,
  ConverseCommand,
  type Message,
  type ToolResultBlock,
} from '@aws-sdk/client-bedrock-runtime';
import { registry, buildToolConfig, type RunContext } from "./toolRegistry";
import type { Diagnosis } from "./diagnosis";
import { SYSTEM_PROMPT } from "./systemPrompt";

const MAX_STEPS = 6;
const MAX_TOKENS = 1024;

const bedrock = new BedrockRuntimeClient({ region: process.env.AWS_REGION ?? 'ca-central-1' });

export type AgentOutcome =
    | 'diagnosed'
    | 'no_diagnosis'
    | 'invalid_diagnosis'
    | 'step_limit'
    | 'model_error';


export type AgentRun = {
    outcome: AgentOutcome;
    diagnosis?: Diagnosis;
    detail?: string;
    steps: number;
    toolsCalled: string[];
    inputTokens: number;
    outputTokens: number;
    latencyMs: number;
}

export async function runAgent(question: string, modelId: string, aliases:AliasMap): Promise<AgentRun> {
    const ctx: RunContext = { aliases, calledTools: new Set() };
    const messages: Message[] = [{ role: 'user', content: [{ text: question }] }];
    const toolsCalled: string[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let latencyMs = 0;
    let steps = 0;
    let correctionsLeft = 1;

    const finish = (outcome: AgentOutcome, extra: { diagnosis?: Diagnosis; detail?: string } = {}): AgentRun => {
        const run: AgentRun = { outcome, ...extra, steps, toolsCalled, inputTokens, outputTokens, latencyMs };
        console.log(JSON.stringify({
            msg: 'agent_run', modelId, outcome, steps, toolsCalled, inputTokens, outputTokens, latencyMs, detail: extra.detail,
        }));
        return run;
    };

    while (steps<MAX_STEPS) {
        steps++;

        let res;
        try {
            res = await callBedrock(modelId, messages)

        }catch(err) {
            return finish('model_error', { detail: String(err) });
        }

        inputTokens += res.usage?.inputTokens ?? 0;
        outputTokens += res.usage?.outputTokens ?? 0;
        latencyMs += res.metrics?.latencyMs ?? 0;

        //Keep the model's reply as it was 
        const reply = res.output?.message;
        if(!reply) return finish('no_diagnosis', { detail: 'Empty response from model' });
        messages.push(reply)

        // model must be asking for tools
        if( res.stopReason !== 'tool_use') {
            return finish('no_diagnosis', { detail: `Model stopped with ${res.stopReason}` });
        }

        const results: ToolResultBlock[] = [];

        for (const block of reply.content ?? []) {
            const use = block.toolUse;
            if (!use?.toolUseId || !use.name) continue;
            
            toolsCalled.push(use.name);
            const tool = registry[use.name];

            if(!tool) {
                results.push(errorResult(use.toolUseId, 'UNKNOWN_TOOL', `No tool named ${use.name}.`));
                continue;
            }

            if(tool.kind === 'final') {
                const check = tool.validate(use.input, ctx)
                if(check.ok) return finish('diagnosed', { diagnosis: check.diagnosis });
                if (correctionsLeft === 0) return finish('invalid_diagnosis', {detail: check.reason});
                console.warn(JSON.stringify({ msg: 'agent_diagnosis_rejected', step: steps, reason: check.reason }));
                correctionsLeft--;
                results.push(errorResult(use.toolUseId, 'INVALID_DIAGNOSIS', check.reason));
                continue;
            }

            ctx.calledTools.add(use.name);
            let output: object;

            try {
                output = await tool.run(use.input, ctx);

            }catch(err) {
                console.error(JSON.stringify({ msg: 'agent_tool_crashed', tool: use.name, err: String(err) }));
                output = { error: 'TOOL_FAILED', message: 'This tool failed unexpectedly. Do not retry it.' };
            }

            // final check: no real account ID may leave this process
            const safe = redactAccountIds(output, aliases, use.name);
            results.push({
                toolUseId: use.toolUseId,
                content: [{ json: safe }],
                status: 'error' in output ? 'error' : 'success',
            });

        }
        messages.push({ role: 'user', content: results.map((r) => ({ toolResult: r })) });
        
    }
    return finish('step_limit', { detail: `No diagnosis after ${MAX_STEPS} model calls` });
}

async function callBedrock(modelId: string, messages: Message[]) {
    const res = await bedrock.send(new ConverseCommand({
        modelId, 
        system:[{text: SYSTEM_PROMPT}],
        messages,
        toolConfig: buildToolConfig(),
        inferenceConfig: {maxTokens: MAX_TOKENS},
    }))
    return res
}

function errorResult(toolUseId: string, error: string, message: string): ToolResultBlock {
    return { toolUseId, content: [{ json: { error, message } }], status: 'error' };
}

function redactAccountIds(output: object, aliases: AliasMap, toolName: string) {
    const text = JSON.stringify(output);
    let leaked = false;
    const safeText = text.replace(ACCOUNT_ID_PATTERN, (realId) => {
        leaked = true;
        return aliases.toAlias(realId);
    });
    if (leaked) console.warn(JSON.stringify({ msg: 'agent_alias_leak', tool: toolName }));
    return JSON.parse(safeText);
}