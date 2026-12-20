const buckets = new Map();

const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 10;
const BLOCK_MS = 300_000;
const MAX_BUCKETS = 5_000;
let cleanupCounter = 0;

function getClientIp(request) {
  const xff = request.headers.get("x-forwarded-for") || "";
  return request.headers.get("cf-connecting-ip") || xff.split(",")[0].trim() || "unknown";
}

function cleanupBuckets(now) {
  cleanupCounter += 1;
  if (cleanupCounter % 100 !== 0 && buckets.size <= MAX_BUCKETS) return;

  for (const [ip, bucket] of buckets) {
    const activeBlock = bucket.blockedUntil > now;
    const activeWindow = now - bucket.windowStart <= WINDOW_MS;
    if (!activeBlock && !activeWindow) buckets.delete(ip);
  }

  while (buckets.size > MAX_BUCKETS) {
    const oldest = buckets.keys().next().value;
    if (!oldest) break;
    buckets.delete(oldest);
  }
}

// options 允许分用途限流：keyPrefix 隔离不同端点的桶，maxAttempts/windowMs/blockMs 覆盖默认阈值。
// 注意这仍是单 isolate 内存计数（跨 isolate 不共享），只作第一道闸；跨 isolate 的持久限制见各端点自己的 KV/D1 逻辑。
export function checkRateLimit(request, { keyPrefix = "", maxAttempts = MAX_ATTEMPTS, windowMs = WINDOW_MS, blockMs = BLOCK_MS } = {}) {
  const rawIp = getClientIp(request);
  const ip = keyPrefix ? `${keyPrefix}:${rawIp}` : rawIp;
  const now = Date.now();
  cleanupBuckets(now);
  let bucket = buckets.get(ip);

  if (!bucket) {
    bucket = { attempts: 0, windowStart: now, blockedUntil: 0 };
    buckets.set(ip, bucket);
  }

  if (bucket.blockedUntil > now) {
    const remaining = Math.ceil((bucket.blockedUntil - now) / 1000);
    return { allowed: false, status: 429, error: `Too many attempts. Try again in ${remaining}s` };
  }

  if (now - bucket.windowStart > windowMs) {
    bucket.attempts = 0;
    bucket.windowStart = now;
  }

  bucket.attempts += 1;

  if (bucket.attempts > maxAttempts) {
    bucket.blockedUntil = now + blockMs;
    const blockedFor = blockMs === BLOCK_MS ? "5 minutes" : `${Math.round(blockMs / 1000)}s`;
    return { allowed: false, status: 429, error: `Too many attempts. Blocked for ${blockedFor}` };
  }

  return { allowed: true };
}

export function resetRateLimit() {
  buckets.clear();
}