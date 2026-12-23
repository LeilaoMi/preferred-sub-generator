// 门禁自守：未来时钟门（LeilaoMi/preferred-sub-generator#43）不许被无声删掉。
// 任何 workflow 删掉 test:future-clock 步骤、package.json 删脚本、或加
// continue-on-error 把门变摆设，本测试都会红。见 Pally 对 #43 的 NOTE 1。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");

test("package.json 保留 test 与 test:future-clock 脚本", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.ok(pkg.scripts?.test, "scripts.test 缺失");
  assert.equal(pkg.scripts?.["test:future-clock"], "node --require ./tests/helpers/future-clock.cjs --test");
  assert.ok(existsSync(join(root, "tests/helpers/future-clock.cjs")), "future-clock.cjs 缺失");
});

for (const wf of ["ci.yml", "deploy-pages.yml", "update.yml"]) {
  test(`${wf} 跑 npm test 与未来时钟门且无 continue-on-error`, () => {
    // 剥掉注释行再匹配：注释掉步骤不算有门（Codex Luna 审查 #44 抓到的绕法）
    const y = read(`.github/workflows/${wf}`)
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    assert.match(y, /^\s*-?\s*run:\s*npm test\b/m, `${wf} 缺 npm test 步骤`);
    assert.match(y, /^\s*-?\s*run:\s*npm run test:future-clock\b/m, `${wf} 缺未来时钟门步骤`);
    // 只查测试步骤块：其他步骤（如可选仓 checkout）的 continue-on-error 合法
    const blocks = y.split(/\n(?=\s*- )/);
    for (const b of blocks) {
      if (/run:\s*npm (test|run test:future-clock)\b/.test(b)) {
        assert.doesNotMatch(b, /continue-on-error:\s*true/, `${wf} 测试步骤不许 continue-on-error`);
        assert.doesNotMatch(b, /^\s*if:/m, `${wf} 测试步骤不许 if 条件跳过`);
        assert.doesNotMatch(b, /\|\|\s*true|;\s*true\b/, `${wf} 测试步骤不许 || true 吞失败`);
      }
    }
  });
}
