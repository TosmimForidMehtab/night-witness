import { OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, ProviderRegistry } from "@future-agi/omega-core";

/**
 * Durable-budget provider wrapper (Milestone E3).
 *
 * The wrapper sits around the actual Omega model provider(s):
 * - every physical `generate` attempt (including attempts made by an
 *   SDK retry composite, via the physical-provider mapper) first calls
 *   the scheduler's reserve hook, which durably consumes one Omega
 *   request before the provider is invoked;
 * - transient failures are retried at most twice per logical operation
 *   with exponential backoff, only while both request budget and the
 *   shift deadline remain;
 * - authentication, quota, unknown, and local-budget failures are
 *   never retried;
 * - provider errors are rethrown as sanitized errors carrying only an
 *   allowlisted reason code — raw provider messages (which may embed
 *   credentials) never propagate into scheduler persistence.
 */

export const MAX_PROVIDER_RETRIES = 2;
export const PROVIDER_RETRY_BASE_DELAY_MS = 1000;

const SAFE_MESSAGES = {
  local_budget_exhausted: "Local Omega request budget exhausted.",
  monetary_budget_exhausted: "Monetary budget exhausted.",
  monetary_budget_unavailable: "Monetary budget cannot be enforced for this provider.",
  provider_rate_limited: "Model provider rate limited the request.",
  provider_timeout: "Model provider timed out.",
  temporary_network_failure: "Temporary model provider network failure.",
  temporary_server_error: "Temporary model provider server error.",
  authentication_failed: "Model provider authentication failed.",
  provider_quota_exhausted: "Model provider quota exhausted.",
  unknown_provider_failure: "Model provider request failed.",
};

export class ProviderBudgetError extends Error {
  constructor(code) {
    super(SAFE_MESSAGES[code] ?? SAFE_MESSAGES.local_budget_exhausted);
    this.name = "ProviderBudgetError";
    this.providerCode = code;
    this.classification = code;
    this.retryable = false;
    this.localBudget = true;
  }
}

function errorChain(error) {
  const chain = [];
  const seen = new Set();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current) && chain.length < 8) {
    seen.add(current);
    chain.push(current);
    current = current.cause ?? current.response?.error ?? current.error;
  }
  return chain;
}

function statusFrom(entry) {
  for (const value of [entry?.status, entry?.statusCode, entry?.httpStatus, entry?.response?.status]) {
    if (Number.isInteger(value) && value >= 100 && value <= 599) return value;
  }
  if (Number.isInteger(entry?.code) && entry.code >= 100 && entry.code <= 599) return entry.code;
  return undefined;
}

const NETWORK_CODES = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN",
  "ECONNABORTED", "ECONNRESET", "EPIPE", "ERR_NETWORK", "ERR_SOCKET_CLOSED", "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT", "UND_ERR_CONNECT", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET",
]);

/**
 * Classify a provider failure into an allowlisted reason code. Only
 * structured fields and pattern classes are read; the returned object
 * never carries raw error text.
 */
export function classifyProviderError(error) {
  const chain = errorChain(error);
  const presetEntry = chain.find((entry) => typeof entry?.providerCode === "string" || typeof entry?.classification === "string");
  const preset = presetEntry?.providerCode ?? presetEntry?.classification;
  if (preset && Object.hasOwn(SAFE_MESSAGES, preset)) {
    const retryable = typeof presetEntry.retryable === "boolean"
      ? presetEntry.retryable
      : ["provider_rate_limited", "provider_timeout", "temporary_network_failure", "temporary_server_error"].includes(preset);
    return { code: preset, retryable, status: statusFrom(chain[0]) };
  }
  let status;
  for (const entry of chain) {
    status ??= statusFrom(entry);
  }
  const codes = chain.map((e) => String(e?.code ?? e?.name ?? "").toLowerCase());
  const message = chain.map((e) => String(e?.message ?? "")).join(" ").toLowerCase();

  if (/quota|insufficient[^.]{0,40}(credit|balance|funds)|billing|payment required|credits? exhausted/.test(message)
    || status === 402) {
    return { code: "provider_quota_exhausted", retryable: false, status };
  }
  if (status === 401 || status === 403
    || /unauthori[sz]ed|invalid[^.]{0,30}api.?key|authentication failed|permission denied|forbidden/.test(message)) {
    return { code: "authentication_failed", retryable: false, status };
  }
  if (status === 429 || /rate.?limit|too many requests|resource.?exhausted/.test(message)) {
    return { code: "provider_rate_limited", retryable: true, status };
  }
  if (codes.some((c) => c.includes("timeout") || c === "timeouterror" || c === "aborterror")
    || /tim(ed|eout)|deadline exceeded|timed out/.test(message)) {
    return { code: "provider_timeout", retryable: true, status };
  }
  if (status !== undefined && (status >= 500 || status === 408 || status === 409 || status === 425)) {
    return { code: "temporary_server_error", retryable: true, status };
  }
  if (codes.some((c) => NETWORK_CODES.has(c.toUpperCase()))
    || /fetch failed|network|socket|econnreset|econnrefused|enotfound|eai_again|connection (refused|reset|closed)/.test(message)) {
    return { code: "temporary_network_failure", retryable: true, status };
  }
  return { code: "unknown_provider_failure", retryable: false, status };
}

function sanitizedProviderError(classified) {
  const error = new Error(SAFE_MESSAGES[classified.code] ?? SAFE_MESSAGES.unknown_provider_failure);
  error.name = "ProviderRequestError";
  error.providerCode = classified.code;
  error.classification = classified.code;
  error.retryable = classified.retryable;
  if (classified.status !== undefined) error.status = classified.status;
  return error;
}

/** Extract only provider-reported usage fields; absent fields stay absent. */
export function extractReportedUsage(response) {
  const usage = response?.usage;
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  const num = (value) => (Number.isFinite(value) && value >= 0 ? value : null);
  const costUsd = num(usage.costUsd)
    ?? (usage.providerReportedByok === true ? null : num(usage.providerReportedCost));
  const extracted = {
    promptTokens: num(usage.inputTokens),
    completionTokens: num(usage.outputTokens),
    reasoningTokens: num(usage.reasoningTokens),
    totalTokens: num(usage.totalTokens),
    costUsd,
  };
  return Object.values(extracted).some((v) => v !== null) ? extracted : null;
}

export function providerRetryDelayMs(retryIndex, baseDelayMs = PROVIDER_RETRY_BASE_DELAY_MS) {
  const base = Number.isFinite(baseDelayMs) && baseDelayMs >= 0 ? baseDelayMs : PROVIDER_RETRY_BASE_DELAY_MS;
  return base * 2 ** Math.min(Math.max(0, retryIndex), 10);
}

async function invokeCounted(provider, request, hooks) {
  hooks.reserve(request);
  try {
    const response = await provider.generate(request);
    const usage = extractReportedUsage(response);
    if (usage) hooks.recordUsage?.(usage);
    else hooks.recordSuccess?.();
    return response;
  } catch (error) {
    throw sanitizedProviderError(classifyProviderError(error));
  }
}

/** Count/reserve one physical attempt. No retry policy lives here. */
function countedLeaf(provider, hooks) {
  const wrapped = Object.create(provider);
  Object.defineProperty(wrapped, "generate", {
    configurable: true,
    enumerable: true,
    value: (request) => invokeCounted(provider, request, hooks),
  });
  if (typeof provider.stream === "function") {
    Object.defineProperty(wrapped, "stream", {
      configurable: true,
      enumerable: true,
      value: async function* countStream(request) {
        hooks.reserve(request);
        try {
          for await (const event of provider.stream(request)) {
            const usage = extractReportedUsage(event?.usage ? { usage: event.usage } : event);
            if (usage) hooks.recordUsage?.(usage);
            yield event;
          }
          hooks.recordSuccess?.();
        } catch (error) {
          throw sanitizedProviderError(classifyProviderError(error));
        }
      },
    });
  }
  return wrapped;
}

/** Meter every physical attempt, including SDK composite retries. */
function countedProvider(provider, hooks) {
  const physicalMap = provider?.[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP];
  if (typeof physicalMap === "function") {
    try {
      return physicalMap((leaf) => countedLeaf(leaf, hooks));
    } catch {
      return countedLeaf(provider, hooks);
    }
  }
  return countedLeaf(provider, hooks);
}

async function retryOrThrow(error, retriesUsed, request, hooks) {
  if (error instanceof ProviderBudgetError) throw error;
  const classified = classifyProviderError(error);
  if (!classified.retryable || retriesUsed >= MAX_PROVIDER_RETRIES) {
    hooks.recordFailure?.(classified, { exhausted: true });
    throw sanitizedProviderError(classified);
  }
  const delay = hooks.retryDelayMs?.(retriesUsed) ?? providerRetryDelayMs(retriesUsed);
  const withinDeadline = hooks.deadlineMs === undefined
    || hooks.nowMs() + delay < hooks.deadlineMs;
  if (!withinDeadline) {
    hooks.recordFailure?.(classified, { exhausted: true, deadline: true });
    throw sanitizedProviderError(classified);
  }
  if (hooks.hasBudget && !hooks.hasBudget(request)) {
    const blocked = hooks.blockedCode?.(request) ?? "local_budget_exhausted";
    const blockedClassified = { code: blocked, retryable: false };
    hooks.recordFailure?.(blockedClassified, { exhausted: true });
    throw sanitizedProviderError(blockedClassified);
  }
  hooks.recordRetry?.(classified, delay);
  await hooks.sleep(delay);
}

async function generateWithRetries(counted, request, hooks) {
  let retriesUsed = 0;
  for (;;) {
    try {
      return await counted.generate(request);
    } catch (error) {
      await retryOrThrow(error, retriesUsed, request, hooks);
      retriesUsed += 1;
    }
  }
}

async function* streamWithRetries(counted, request, hooks) {
  let retriesUsed = 0;
  let yielded = false;
  for (;;) {
    try {
      for await (const event of counted.stream(request)) {
        yielded = true;
        yield event;
      }
      return;
    } catch (error) {
      if (error instanceof ProviderBudgetError) throw error;
      if (yielded) {
        // Retrying after output could duplicate a partial answer; fail
        // closed with the sanitized classification instead.
        const classified = classifyProviderError(error);
        hooks.recordFailure?.(classified, { exhausted: true });
        throw sanitizedProviderError(classified);
      }
      await retryOrThrow(error, retriesUsed, request, hooks);
      retriesUsed += 1;
    }
  }
}

/**
 * Wrap one provider with durable per-physical-attempt budget counting
 * plus bounded logical retries (at most two) for transient failures.
 */
export function wrapModelProvider(provider, hooks) {
  if (!provider || typeof provider.generate !== "function") return provider;
  const counted = countedProvider(provider, hooks);
  const wrapped = Object.create(counted);
  Object.defineProperty(wrapped, "generate", {
    configurable: true,
    enumerable: true,
    value: (request) => generateWithRetries(counted, request, hooks),
  });
  if (typeof counted.stream === "function") {
    Object.defineProperty(wrapped, "stream", {
      configurable: true,
      enumerable: true,
      value: (request) => streamWithRetries(counted, request, hooks),
    });
  }
  return wrapped;
}

/** Wrap every provider in an Omega ProviderRegistry-shaped registry. */
export function wrapProviderRegistry(registry, hooks) {
  if (!registry) return registry;
  if (typeof registry.list === "function" && typeof registry.get === "function") {
    const wrapped = new ProviderRegistry();
    for (const id of registry.list()) wrapped.register(wrapModelProvider(registry.get(id), hooks));
    return wrapped;
  }
  if (registry.providers instanceof Map) {
    const wrapped = new ProviderRegistry();
    for (const provider of registry.providers.values()) wrapped.register(wrapModelProvider(provider, hooks));
    return wrapped;
  }
  return registry;
}
