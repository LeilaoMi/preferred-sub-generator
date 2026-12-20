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
              if (sql.includes("setup-issued-marker")) {
                // Cue 2127 条件已发行标记：args=[encodedIssuedAt, claimAt, claimTtlMs, -BASE, windowStart, maxFailures]
                // TTL 按语句执行瞬间的服务端时钟判定（真实 SQL 用 julianday('now')，见 admin-setup.js），
                // 这里在 bound.run() 真正执行时取 Date.now() 镜像服务端时钟：包装层在执行前停顿、时钟推进
                // 多久就过期多久，与客户端 bind 冻结值无关。本次 claim 行必须仍在且仍在 TTL 内、场上无任何
                // 已发行标记行（at < -BASE）、窗口失败 <max 才落标记行。
                const serverNow = Date.now();
                // 按真实 SQL 形态选口径镜像：含 julianday('now') 时在执行瞬间用服务端时钟判 TTL；
                // 若 SQL 被变异回客户端 bind 的 ceiling 形态，假件随之按旧口径执行，好让回归杀死该变异。
                const claimFresh = sql.includes("julianday('now')")
                  ? rows.some((r) => r.at === args[1] && r.at + serverNow < args[2])
                  : rows.some((r) => r.at === args[1] && r.at < args[2]);
                const markerExists = rows.some((r) => r.at < args[3]);
                const failures = rows.filter((r) => r.at > args[4] && r.at > 0).length;
                if (!claimFresh || markerExists || failures >= args[5]) return { success: true, meta: { changes: 0 } };
                rows.push({ at: args[0] });
                return { success: true, meta: { changes: 1 } };
              }
              if (sql.includes("setup-claim")) {
                // Cue 2109 claim：真实 bind 共 7 参 args=[claimAt, windowStart, max, -BASE, freshIssuedCeiling, -BASE, claimCeiling]；
                // 失败超限、宽限内已有已发行标记（at < -BASE 且 < freshIssuedCeiling）、或已有未过期在途
                // claim（(-BASE,0) 值域内 at<0 且 at<claimCeiling=args[6]）都拒；超宽限旧标记不挡 claim。
                const failures = rows.filter((r) => r.at > args[1] && r.at > 0).length;
                const blocked = failures >= args[2]
                  || rows.some((r) => (r.at < args[3] && r.at < args[4]) || (r.at < 0 && r.at > args[3] && r.at < args[6]));
                if (blocked) return { success: true, meta: { changes: 0 } };
              } else if (sql.includes("SELECT ? WHERE")) {
                const failures = rows.filter((r) => r.at > args[1] && r.at > 0).length;
                if (failures >= args[2]) return { success: true, meta: { changes: 0 } };
              }
              rows.push({ at: args[0] });
              return { success: true, meta: { changes: 1 } };
            }
            if (sql.startsWith("UPDATE setup_failures")) {
              let changes = 0;
              for (const row of rows) {
                if (row.at === args[0]) { row.at = 0; changes += 1; }
              }
              return { success: true, meta: { changes } };
            }
            if (sql.startsWith("DELETE FROM setup_failures WHERE") && sql.includes("(SELECT COUNT(*)")) {
              // Cue 2030 口径：args=[windowStart, windowStart, max]，只删窗口内正失败行，
              // claim 负行保留到写 token 之后（成功转 at=0，失败/被拒释放）。
              const [windowStart, , maxFailures] = args;
              const inWindow = rows.filter((r) => r.at > windowStart && r.at > 0).length;
              if (inWindow >= maxFailures) return { success: true, meta: { changes: 0 } };
              let deleted = 0;
              for (let i = rows.length - 1; i >= 0; i -= 1) {
                if (rows[i].at > windowStart && rows[i].at > 0) {
                  rows.splice(i, 1);
                  deleted += 1;
                }
              }
              return { success: true, meta: { changes: deleted } };
            }
            if (sql.startsWith("DELETE FROM setup_failures WHERE")) {
              if (sql.includes("setup-expired-issued-recovery")) {
                // Cue 2109 恢复删除：args=[-BASE, expiredCeiling]，只删已发行标记值域内超宽限的行。
                let deleted = 0;
                for (let i = rows.length - 1; i >= 0; i -= 1) {
                  if (rows[i].at < args[0] && rows[i].at >= args[1]) { rows.splice(i, 1); deleted += 1; }
                }
                return { success: true, meta: { changes: deleted } };
              }
              if (sql.includes("WHERE at = ?")) {
                let deleted = 0;
                for (let i = rows.length - 1; i >= 0; i -= 1) {
                  if (rows[i].at === args[0]) { rows.splice(i, 1); deleted += 1; }
                }
                return { success: true, meta: { changes: deleted } };
              }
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
            if (sql.includes("at <= 0")) {
              if (throwOnRead) throw new Error("d1 read boom");
              const results = rows
                .filter((r) => r.at <= 0)
                .sort((a, b) => b.at - a.at)
                .map((r) => ({ at: r.at }));
              return { results };
            }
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

// Cue 2054 故障注入包装（供 pr2-all 多条回归共用，避免每条复制 prepare/KV 包装）：
// 每项返回恢复函数或计数状态；与原测试内联包装逐字等价。
export function breakMarkerInserts(fake, { failAttempts = Infinity, applyFirst = false } = {}) {
  const orig = fake.SPEED_DB.prepare.bind(fake.SPEED_DB);
  let attempts = 0;
  fake.SPEED_DB.prepare = (sql) => {
    const stmt = orig(sql);
    if (!sql.includes("setup-issued-marker")) return stmt;
    return {
      run: stmt.run,
      bind: (...args) => {
        const bound = stmt.bind(...args);
        return {
          run: async () => {
            attempts += 1;
            if (attempts > failAttempts) return bound.run();
            if (applyFirst) await bound.run();
            throw new Error(applyFirst ? "marker insert applied then threw" : "marker insert boom");
          },
          all: bound.all,
        };
      },
      all: stmt.all,
    };
  };
  return () => { fake.SPEED_DB.prepare = orig; };
}

export function breakIssuedMarkerRevert(fake) {
  const orig = fake.SPEED_DB.prepare.bind(fake.SPEED_DB);
  fake.SPEED_DB.prepare = (sql) => {
    const stmt = orig(sql);
    if (!sql.startsWith("DELETE FROM setup_failures WHERE at = ?")) return stmt;
    return {
      run: stmt.run,
      bind: (...bindArgs) => {
        const bound = stmt.bind(...bindArgs);
        return {
          run: async () => {
            if (bindArgs[0] < -4000000000000) throw new Error("issued marker revert boom");
            return bound.run();
          },
          all: bound.all,
        };
      },
    };
  };
  return () => { fake.SPEED_DB.prepare = orig; };
}

export function breakClaimStateReads(fake) {
  const orig = fake.SPEED_DB.prepare.bind(fake.SPEED_DB);
  fake.SPEED_DB.prepare = (sql) => {
    const stmt = orig(sql);
    if (!sql.includes("at <= 0")) return stmt;
    return {
      run: stmt.run,
      bind: (...args) => {
        const bound = stmt.bind(...args);
        return { run: bound.run, all: async () => { throw new Error("d1 reread boom"); } };
      },
      all: async () => { throw new Error("d1 reread boom"); },
    };
  };
  return () => { fake.SPEED_DB.prepare = orig; };
}

export function breakConditionalClear(fake) {
  const orig = fake.SPEED_DB.prepare.bind(fake.SPEED_DB);
  fake.SPEED_DB.prepare = (sql) => {
    const stmt = orig(sql);
    if (!sql.startsWith("DELETE FROM setup_failures WHERE ((")) return stmt;
    return {
      run: stmt.run,
      bind: (...args) => {
        const bound = stmt.bind(...args);
        return { run: async () => { throw new Error("d1 clear boom"); }, all: bound.all };
      },
    };
  };
  return () => { fake.SPEED_DB.prepare = orig; };
}

export function breakValuesInserts(fake) {
  const state = { attempts: 0 };
  const orig = fake.SPEED_DB.prepare.bind(fake.SPEED_DB);
  fake.SPEED_DB.prepare = (sql) => {
    const stmt = orig(sql);
    if (!sql.includes("VALUES (?)")) return stmt;
    return {
      run: stmt.run,
      bind: (...args) => {
        const bound = stmt.bind(...args);
        return {
          run: async () => { state.attempts += 1; throw new Error("restore insert boom"); },
          all: bound.all,
        };
      },
      all: stmt.all,
    };
  };
  state.restore = () => { fake.SPEED_DB.prepare = orig; };
  return state;
}

export function breakKvDelete(kv) {
  const state = { attempts: 0 };
  kv.delete = async () => { state.attempts += 1; throw new Error("kv delete boom"); };
  return state;
}

export function breakKvPut(kv, key) {
  const origPut = kv.put.bind(kv);
  kv.put = async (k, value) => {
    if (k === key) throw new Error("kv put boom");
    return origPut(k, value);
  };
  return () => { kv.put = origPut; };
}

export function countKvPuts(kv, key) {
  const state = { attempts: 0 };
  const origPut = kv.put.bind(kv);
  kv.put = async (k, value) => {
    if (k === key) state.attempts += 1;
    return origPut(k, value);
  };
  return state;
}
