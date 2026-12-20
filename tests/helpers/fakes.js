// 共用测试 fake：Map 型 KV 的 list() 与全局 caches 替身，避免每个测试文件复制一份实现。
export function listFakeKv(data, { prefix = "", limit = 1000, cursor } = {}) {
  const names = [...data.keys()].filter((k) => k.startsWith(prefix)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const start = cursor ? Number(cursor) : 0;
  const slice = names.slice(start, start + limit);
  const next = start + slice.length;
  return { keys: slice.map((name) => ({ name })), list_complete: next >= names.length, cursor: String(next) };
}

export function createMapKv(seed = {}, hooks = {}) {
  const data = new Map(Object.entries(seed));
  const kv = {
    _data: data,
    puts: 0,
    async get(key) {
      if (hooks.getDelayMs) await new Promise((resolve) => setTimeout(resolve, hooks.getDelayMs));
      if (hooks.getThrowKey === key) throw new Error("kv get boom");
      if (hooks.throwAll) throw new Error("kv boom");
      return data.has(key) ? data.get(key) : null;
    },
    async put(key, value) {
      if (hooks.putThrowKey === key) throw new Error("kv put boom");
      if (hooks.throwAll) throw new Error("kv boom");
      kv.puts += 1;
      data.set(key, value);
    },
    async delete(key) { data.delete(key); },
    async list(options) {
      if (hooks.staleList) return { keys: [], list_complete: true };
      return listFakeKv(data, options);
    },
  };
  return kv;
}

export function createUniqueIp(base = "198.51.170") {
  let seq = 0;
  return (prefix = base) => {
    seq += 1;
    return `${prefix}.${seq}`;
  };
}

export function installFakeCaches() {
  const store = new Map();
  const original = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(key) {
        const hit = store.get(key.url);
        return hit ? hit.clone() : null;
      },
      async put(key, response) { store.set(key.url, response.clone()); },
    },
  };
  return {
    store,
    restore() {
      if (original === undefined) delete globalThis.caches;
      else globalThis.caches = original;
    },
  };
}

// 假 D1（setup_failures 档）：每条语句执行瞬间原子生效、语句间可任意交错，
// 与真实 D1/SQLite 单语句原子性一致；同一 fake 供多个模块实例共享即模拟多个 isolate。
export function createSetupD1({ throwOnRead = false } = {}) {
  const rows = [];
  const db = {
    prepare(sql) {
      return {
        bind: (...args) => ({
          async run() {
            if (sql.startsWith("INSERT INTO setup_failures")) {
              if (sql.includes("SELECT ? WHERE")) {
                const failures = rows.filter((r) => r.at > args[1] && r.at > 0).length;
                if (failures >= args[2]) return { success: true, meta: { changes: 0 } };
              }
              rows.push({ at: args[0] });
              return { success: true, meta: { changes: 1 } };
            }
            if (sql.startsWith("DELETE FROM setup_failures WHERE") && sql.includes("(SELECT COUNT(*)")) {
              // 新口径：args=[windowStart, placeholderAt, windowStart, max]，只删窗口内正行 + 本次占位行。
              const [windowStart, placeholderAt, , maxFailures] = args;
              const inWindow = rows.filter((r) => r.at > windowStart && r.at > 0).length;
              if (inWindow >= maxFailures) return { success: true, meta: { changes: 0 } };
              let deleted = 0;
              for (let i = rows.length - 1; i >= 0; i -= 1) {
                if ((rows[i].at > windowStart && rows[i].at > 0) || rows[i].at === placeholderAt) {
                  rows.splice(i, 1);
                  deleted += 1;
                }
              }
              return { success: true, meta: { changes: deleted } };
            }
            if (sql.startsWith("DELETE FROM setup_failures WHERE")) {
              const twoSided = sql.includes("(at > 0 AND at < ?)");
              for (let i = rows.length - 1; i >= 0; i -= 1) {
                const hit = twoSided
                  ? (rows[i].at > 0 && rows[i].at < args[0]) || (rows[i].at < 0 && rows[i].at > args[1])
                  : rows[i].at < args[0];
                if (hit) rows.splice(i, 1);
              }
              return { success: true, meta: { changes: 1 } };
            }
            throw new Error(`Unexpected bound run: ${sql}`);
          },
          async all() {
            if (sql.startsWith("SELECT at FROM setup_failures")) {
              if (throwOnRead) throw new Error("d1 read boom");
              const [since, limit] = args;
              const results = rows
                .filter((r) => r.at > since && r.at > 0)
                .sort((a, b) => b.at - a.at)
                .slice(0, limit)
                .map((r) => ({ at: r.at }));
              return { results };
            }
            throw new Error(`Unexpected all: ${sql}`);
          },
        }),
        async run() {
          if (sql.startsWith("CREATE ")) return { success: true };
          if (sql === "DELETE FROM setup_failures") {
            rows.length = 0;
            return { success: true, meta: { changes: 1 } };
          }
          throw new Error(`Unexpected unbound run: ${sql}`);
        },
      };
    },
  };
  return { SPEED_DB: db, _rows: rows };
}
