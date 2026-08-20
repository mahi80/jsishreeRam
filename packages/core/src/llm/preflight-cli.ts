/**
 * Standalone preflight runner.
 *
 * Two jobs:
 *  - local: `npm run preflight` before a session, to confirm the models you
 *    depend on are still being served.
 *  - CI: the weekly model-canary workflow, so a provider decommission surfaces
 *    on a Tuesday morning rather than mid-interview.
 *
 * Reads keys from the environment ONLY here. The app itself never does this -
 * it reads from Windows DPAPI via safeStorage. This is a dev/CI entry point.
 */
import { preflight } from './preflight.ts';
import { ENV_KEYS } from './models.ts';

const keys = {
  anthropic: process.env[ENV_KEYS.anthropic],
  groq: process.env[ENV_KEYS.groq],
  gemini: process.env[ENV_KEYS.gemini],
};

const configured = Object.entries(keys)
  .filter(([, v]) => v)
  .map(([k]) => k);

console.log(`preflight: keys present for [${configured.join(', ') || 'none'}]`);

const result = await preflight(keys);
console.log(result.summary || '  (nothing to report)');

if (result.ok) {
  console.log('\npreflight OK - every required model is live.');
  process.exit(0);
}

console.error('\npreflight FAILED - do not start a session until this is resolved.');
for (const m of result.missing.filter((x) => !x.optional)) {
  if (m.replacement) {
    console.error(`  fix: replace ${m.id} with ${m.replacement} in packages/core/src/llm/models.ts`);
  } else {
    console.error(`  fix: ${m.provider} no longer lists ${m.id}; pick a current ID from its models endpoint`);
  }
}
process.exit(1);
