import { AliasMap } from '../src/agent/aliases';
import { runAgent } from '../src/agent/loop';

const MODEL_ID = process.env.AGENT_MODEL_ID ?? 'us.anthropic.claude-haiku-4-5-20251001-v1:0';

async function main() {
  const question = process.argv.slice(2).join(' ');
  if (!question) {
    console.error('Usage: npx tsx scripts/ask.ts "<question>"');
    process.exit(1);
  }

  const aliases = new AliasMap();
  const run = await runAgent(question, MODEL_ID, aliases);

  console.log(`\noutcome: ${run.outcome}   steps: ${run.steps}   tools: ${run.toolsCalled.join(' -> ')}`);
  console.log(`tokens: ${run.inputTokens} in / ${run.outputTokens} out   model latency: ${run.latencyMs} ms`);

  if (run.diagnosis) {
    console.log('\n' + aliases.unaliasText(JSON.stringify(run.diagnosis, null, 2)));
  } else {
    console.log('detail:', run.detail);
  }
}

main().catch((err) => {
  console.error('Script failed:', err);
  process.exit(1);
});