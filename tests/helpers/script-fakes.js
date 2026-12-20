// 脚本层测试共用假件：Cloudflare KV REST 假 fetch（GET/PUT /values/、/limits 500），
// 其余请求交给各用例的 gp 回调。原先 pr1-false-green 与 pr1-all 各抄一份，抽出共用。
export const SCRIPT_KV = { accountId: "a", namespaceId: "n", apiToken: "t" };

export function makeScriptKvFetch(kvData, gp) {
  return async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://api.cloudflare.com")) {
      const key = decodeURIComponent(u.split("/values/")[1]);
      if (init.method === "PUT") {
        kvData.set(key, init.body);
        return new Response("", { status: 200 });
      }
      return kvData.has(key)
        ? new Response(kvData.get(key), { status: 200 })
        : new Response("", { status: 404 });
    }
    if (u.includes("/limits")) return new Response("{}", { status: 500 });
    return gp(u, init);
  };
}
