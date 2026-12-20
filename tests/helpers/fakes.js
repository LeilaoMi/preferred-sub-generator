// 共用测试 fake：Map 型 KV 的 list() 与全局 caches 替身，避免每个测试文件复制一份实现。
export function listFakeKv(data, { prefix = "", limit = 1000, cursor } = {}) {
  const names = [...data.keys()].filter((k) => k.startsWith(prefix)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const start = cursor ? Number(cursor) : 0;
  const slice = names.slice(start, start + limit);
  const next = start + slice.length;
  return { keys: slice.map((name) => ({ name })), list_complete: next >= names.length, cursor: String(next) };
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
