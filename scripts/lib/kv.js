// P-13: KV 客户端有界重试——网络抖动/5xx/429 时退避重试（默认共 3 次），
// 业务 4xx（鉴权、参数错）不重试。注意这只是单键写入的重试：多键顺序写本身仍非原子，
// 中途失败会留下混合代际，这是 KV 本身的限制，文档里已写明，不假装解决。
const DEFAULT_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 300;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function kvRequest({ retries = DEFAULT_RETRIES, retryDelayMs = DEFAULT_RETRY_DELAY_MS, sleepImpl = defaultSleep, attempt }) {
  const maxRetries = Number.isFinite(Number(retries)) && Number(retries) >= 0 ? Math.floor(Number(retries)) : DEFAULT_RETRIES;
  let lastError;
  for (let i = 0; i <= maxRetries; i += 1) {
    try {
      const response = await attempt();
      if (response.ok || response.status === 404) return response;
      if (response.status !== 429 && response.status < 500) return response;
      lastError = new Error(`Cloudflare KV request failed: ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    if (i < maxRetries) await sleepImpl(retryDelayMs * 2 ** i);
  }
  throw lastError;
}

export async function writeKvValue({ accountId, namespaceId, apiToken, key, value, fetchImpl = fetch, retries, retryDelayMs, sleepImpl }) {
  const response = await kvRequest({
    retries, retryDelayMs, sleepImpl,
    attempt: () => fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${namespaceId}/values/${encodeURIComponent(key)}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "text/plain; charset=utf-8",
        },
        body: typeof value === "string" ? value : JSON.stringify(value),
      },
    ),
  });

  if (!response.ok) {
    throw new Error(`Cloudflare KV write failed for ${key}: ${response.status}`);
  }
}

export async function readKvValue({ accountId, namespaceId, apiToken, key, fetchImpl = fetch, retries, retryDelayMs, sleepImpl }) {
  const response = await kvRequest({
    retries, retryDelayMs, sleepImpl,
    attempt: () => fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${namespaceId}/values/${encodeURIComponent(key)}`,
      {
        headers: {
          Authorization: `Bearer ${apiToken}`,
        },
      },
    ),
  });

  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Cloudflare KV read failed for ${key}: ${response.status}`);
  }
  return response.text();
}

export async function deleteKvValue({ accountId, namespaceId, apiToken, key, fetchImpl = fetch, retries, retryDelayMs, sleepImpl }) {
  const response = await kvRequest({
    retries, retryDelayMs, sleepImpl,
    attempt: () => fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${namespaceId}/values/${encodeURIComponent(key)}`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${apiToken}`,
        },
      },
    ),
  });

  if (response.status === 404) return;
  if (!response.ok) {
    throw new Error(`Cloudflare KV delete failed for ${key}: ${response.status}`);
  }
}
