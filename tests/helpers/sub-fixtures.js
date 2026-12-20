// PR3 测试共用夹具：Map 型假 KV、订阅 env、带读 token 的请求、反馈条目构造。
// 此前 pr3-rework2 / pr3-supplement / pr3-all 三份测试各复制一份同名 helper，
// Sonar 在 PR 新代码上计 duplicated lines（82 行）超 3% 阈值，抽到此处只留一份。
export function mapKv(entries = []) {
  const data = new Map(entries);
  return { _data: data, async get(k) { return data.get(k) ?? null; }, async put(k, v) { data.set(k, v); } };
}

export function subEnv(entries, extra = {}) {
  return {
    SUB_KV: mapKv(entries), SUB_TOKEN: "secret-token", SUB_READ_TOKEN: "read-token",
    VLESS_UUID: "11111111-1111-4111-8111-111111111111", VLESS_SNI: "example.com", VLESS_HOST: "example.com",
    VLESS_PATH: "/ws", VLESS_PORT: "443", VLESS_TYPE: "ws", VLESS_SECURITY: "tls", ...extra,
  };
}

export const authReq = (path) => new Request(`https://example.com${path}`, { headers: { Authorization: "Bearer read-token" } });

export function makeFb(at) {
  return (address, colo, extra = {}) => ({ at, address, port: 443, rtt: 50, ok: true, colo, region: "CN-CT", clientHash: "h", ...extra });
}
