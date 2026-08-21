import {
  DECOMMISSIONED,
  ENDPOINTS,
  requiredModelIds,
  type ProviderId,
} from './models.ts';

/**
 * Boot-time verification that every model ID the app will ask for is still
 * being served. This is the direct fix for the failure mode that has already
 * bitten this project twice (gemma2-9b-it, then the whole Llama family):
 * the provider retires a model, the docs lag, and you find out mid-session.
 *
 * Deliberately uses plain fetch (Node 24 built-in = undici) rather than each
 * vendor's SDK, so tests can intercept it with an undici MockAgent and no
 * injection seam is needed in production code.
 */

export interface ProviderProbe {
  provider: ProviderId;
  ok: boolean;
  latencyMs: number;
  modelIds: string[];
  error?: string;
}

export interface MissingModel {
  provider: ProviderId;
  id: string;
  optional: boolean;
  /** Populated when we know exactly why it is gone. */
  decommissionedOn?: string;
  replacement?: string;
}

export interface PreflightResult {
  /** False only when something REQUIRED is broken. Optional gaps warn. */
  ok: boolean;
  probes: ProviderProbe[];
  missing: MissingModel[];
  /** Ready to print. */
  summary: string;
}

export type PreflightKeys = { [K in ProviderId]?: string | undefined };

const TIMEOUT_MS = 8000;

async function listAnthropicModels(key: string): Promise<string[]> {
  const res = await fetch(`${ENDPOINTS.anthropic.models}?limit=1000`, {
    headers: {
      'x-api-key': key,
      'anthropic-version': ENDPOINTS.anthropic.version,
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  const body = (await res.json()) as { data?: { id?: string }[] };
  return (body.data ?? []).flatMap((m) => (m.id ? [m.id] : []));
}

async function listGroqModels(key: string): Promise<string[]> {
  const res = await fetch(ENDPOINTS.groq.models, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  const body = (await res.json()) as { data?: { id?: string }[] };
  return (body.data ?? []).flatMap((m) => (m.id ? [m.id] : []));
}

async function listGeminiModels(key: string): Promise<string[]> {
  // Header form, never ?key= - a secret in a URL lands in proxy logs and
  // crash reports.
  const res = await fetch(`${ENDPOINTS.gemini.models}?pageSize=200`, {
    headers: { 'x-goog-api-key': key },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  const body = (await res.json()) as { models?: { name?: string }[] };
  // Gemini returns "models/gemini-3.7-flash"; callers configure the bare id.
  return (body.models ?? []).flatMap((m) =>
    m.name ? [m.name.replace(/^models\//, '')] : [],
  );
}

async function listOpenAiModels(key: string): Promise<string[]> {
  // Same wire shape as Groq - OpenAI's own /models endpoint.
  const res = await fetch(ENDPOINTS.openai.models, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  const body = (await res.json()) as { data?: { id?: string }[] };
  return (body.data ?? []).flatMap((m) => (m.id ? [m.id] : []));
}

const LISTERS: Record<ProviderId, (key: string) => Promise<string[]>> = {
  anthropic: listAnthropicModels,
  groq: listGroqModels,
  gemini: listGeminiModels,
  openai: listOpenAiModels,
};

async function probe(provider: ProviderId, key: string | undefined): Promise<ProviderProbe> {
  const t0 = Date.now();
  if (!key) {
    return { provider, ok: false, latencyMs: 0, modelIds: [], error: 'no API key configured' };
  }
  try {
    const modelIds = await LISTERS[provider](key);
    return { provider, ok: true, latencyMs: Date.now() - t0, modelIds };
  } catch (e) {
    return {
      provider,
      ok: false,
      latencyMs: Date.now() - t0,
      modelIds: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function preflight(keys: PreflightKeys): Promise<PreflightResult> {
  const required = requiredModelIds();
  // Probe a provider when we genuinely depend on it, or when the user has
  // configured a key for it. An optional provider the user has opted out of
  // is skipped entirely rather than warning "no API key" on every boot.
  const providers = [...new Set(required.map((m) => m.provider))].filter(
    (p) => required.some((m) => m.provider === p && !m.optional) || keys[p],
  );
  const probes = await Promise.all(providers.map((p) => probe(p, keys[p])));
  const byProvider = new Map(probes.map((p) => [p.provider, p]));

  const missing: MissingModel[] = [];
  for (const { provider, id, optional } of required) {
    const p = byProvider.get(provider);
    // A provider we could not reach is a separate failure; do not also report
    // every one of its models as missing.
    if (!p || !p.ok) continue;
    if (p.modelIds.includes(id)) continue;
    const dead = DECOMMISSIONED[id];
    missing.push({
      provider,
      id,
      optional,
      ...(dead ? { decommissionedOn: dead.on, replacement: dead.replacement } : {}),
    });
  }

  // A provider that only serves optional models may be down without blocking start.
  const requiredProviders = new Set(
    required.filter((m) => !m.optional).map((m) => m.provider),
  );
  const providerFailure = probes.some((p) => !p.ok && requiredProviders.has(p.provider));
  const ok = !providerFailure && !missing.some((m) => !m.optional);

  return { ok, probes, missing, summary: renderSummary(probes, missing, requiredProviders) };
}

function renderSummary(
  probes: ProviderProbe[],
  missing: MissingModel[],
  requiredProviders: Set<ProviderId>,
): string {
  const lines: string[] = [];
  for (const p of probes) {
    if (p.ok) {
      lines.push(`  ok    ${p.provider.padEnd(9)} ${p.modelIds.length} models, ${p.latencyMs}ms`);
    } else {
      const severity = requiredProviders.has(p.provider) ? 'FAIL ' : 'warn ';
      lines.push(`  ${severity} ${p.provider.padEnd(9)} ${p.error}`);
    }
  }
  for (const m of missing) {
    const severity = m.optional ? 'warn ' : 'GONE ';
    lines.push(
      m.decommissionedOn
        ? `  ${severity} ${m.provider}/${m.id} was decommissioned on ${m.decommissionedOn} - use ${m.replacement}`
        : `  ${severity} ${m.provider}/${m.id} is not in the provider's model list`,
    );
  }
  return lines.join('\n');
}
