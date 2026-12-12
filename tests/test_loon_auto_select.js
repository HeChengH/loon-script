#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const scriptCode = fs.readFileSync(
  path.join(__dirname, "..", "loon_auto_select.js"),
  "utf8"
);

function runScenario({ name, argument, groups, selected, probePlan, store, network }) {
  return new Promise((resolve, reject) => {
    const logs = [];
    const notifications = [];
    const calls = [];
    const currentSelected = { ...selected };
    const t0 = Date.now();

    const sandbox = {
      console: { log: (...a) => logs.push(a.join(" ")) },
      setTimeout,
      clearTimeout,
      Date,
      Math,
      Map,
      Set,
      Promise,
      JSON,
      Array,
      String,
      Number,
      Boolean,
      RegExp,
      Object,
      parseInt,
      parseFloat,
      decodeURIComponent,
      Uint8Array,
      $argument: argument || "",
      $config: {
        getSubPolicies(g, cb) {
          if (g in groups) {
            setTimeout(() => cb(JSON.stringify(groups[g])), 5);
          } else {
            setTimeout(() => cb(""), 5);
          }
        },
        getSelectedPolicy(g) {
          return currentSelected[g] || "";
        },
        setSelectPolicy(g, target) {
          if (!groups[g] || !groups[g].includes(target)) return false;
          currentSelected[g] = target;
          return true;
        },
      },
      $httpClient: {
        get(opts, cb) {
          calls.push({ node: opts.node, url: opts.url, timeout: opts.timeout, binary: opts["binary-mode"] });
          const m = opts.url.match(/bytes=(\d+)/);
          const bytes = m ? parseInt(m[1], 10) : 0;
          const spec = probePlan(opts.node, bytes);
          setTimeout(() => {
            if (spec.err) {
              cb(spec.err, null, null);
            } else {
              cb(null, { status: spec.status ?? 200 }, new Uint8Array(spec.size ?? bytes));
            }
          }, spec.delayMs);
        },
      },
      $notification: {
        post(title, sub, body) {
          notifications.push({ title, sub, body });
        },
      },
      $done() {
        resolve({ name, selected: currentSelected, logs, notifications, calls, elapsedMs: Date.now() - t0 });
      },
    };

    if (store) {
      sandbox.$persistentStore = {
        read: (k) => (k in store ? store[k] : null),
        write: (v, k) => {
          store[k] = String(v);
          return true;
        },
      };
    }
    if (network) {
      sandbox.$network = network;
    }

    try {
      vm.runInNewContext(scriptCode, sandbox, { filename: "loon_auto_select.js" });
    } catch (e) {
      reject(e);
    }
  });
}

(async () => {
  const r1 = await runScenario({
    name: "1. 正常优选切换",
    argument: "groups=Proxy&bytes=262144&timeout=4500&ratio=0.7&minGain=80&notify=true",
    groups: { Proxy: ["node-1", "node-2", "node-5"] },
    selected: { Proxy: "node-1" },
    probePlan: (node) => ({
      "node-1": { delayMs: 200 },
      "node-2": { err: "timeout", delayMs: 50 },
      "node-5": { delayMs: 40 },
    }[node]),
  });
  assert.strictEqual(r1.selected.Proxy, "node-5");
  assert.strictEqual(r1.notifications.length, 1);
  assert.strictEqual(r1.calls[0].binary, true);

  const r2 = await runScenario({
    name: "2. 防抖滞回不误切",
    argument: "groups=Proxy&ratio=0.7&minGain=300",
    groups: { Proxy: ["node-3", "node-5"] },
    selected: { Proxy: "node-5" },
    probePlan: (node) => ({
      "node-3": { delayMs: 60 },
      "node-5": { delayMs: 80 },
    }[node]),
  });
  assert.strictEqual(r2.selected.Proxy, "node-5");

  const r3 = await runScenario({
    name: "3. 当前节点失效立刻切",
    argument: "groups=Proxy&ratio=0.7&minGain=300",
    groups: { Proxy: ["node-1", "node-5"] },
    selected: { Proxy: "node-1" },
    probePlan: (node) => ({
      "node-1": { err: "timeout", delayMs: 30 },
      "node-5": { delayMs: 120 },
    }[node]),
  });
  assert.strictEqual(r3.selected.Proxy, "node-5");

  const r4 = await runScenario({
    name: "4. 极端晚高峰降级 32KB",
    argument: "groups=Proxy&bytes=262144&fallbackBytes=32768",
    groups: { Proxy: ["node-1", "node-4", "node-5"] },
    selected: { Proxy: "node-1" },
    probePlan: (node, bytes) => {
      if (bytes === 262144) return { err: "timeout", delayMs: 20 };
      return {
        "node-1": { err: "timeout", delayMs: 20 },
        "node-4": { delayMs: 30 },
        "node-5": { delayMs: 90 },
      }[node];
    },
  });
  assert.strictEqual(r4.selected.Proxy, "node-4");

  const r5 = await runScenario({
    name: "5. 多组缓存复用与过滤",
    argument: "groups=Proxy,CDN,ManualDirect&minGain=50",
    groups: {
      Proxy: ["node-1", "node-5", "剩余流量: 100GB"],
      CDN: ["DIRECT", "node-5", "node-fast", "官网: example.com"],
      ManualDirect: ["DIRECT", "node-5"],
    },
    selected: { Proxy: "node-1", CDN: "node-5", ManualDirect: "DIRECT" },
    probePlan: (node) => ({
      "node-1": { delayMs: 180 },
      "node-5": { delayMs: 100 },
      "node-fast": { delayMs: 20 },
    }[node]),
  });
  assert.strictEqual(r5.selected.Proxy, "node-5");
  assert.strictEqual(r5.selected.CDN, "node-fast");
  assert.strictEqual(r5.selected.ManualDirect, "DIRECT");
  assert.strictEqual(r5.calls.filter((c) => c.node === "node-5").length, 1);
  assert.strictEqual(r5.calls.filter((c) => c.node.includes("流量") || c.node.includes("官网")).length, 0);

  const r6 = await runScenario({
    name: "6. 不存在策略组安全退出",
    argument: "groups=nonexistent",
    groups: {},
    selected: {},
    probePlan: () => ({ delayMs: 10 }),
  });
  assert.strictEqual(r6.calls.length, 0);

  // 7. 切网延迟等待生效
  const store7 = {};
  const r7 = await runScenario({
    name: "7. delay 延迟等待生效",
    argument: "groups=Proxy&delay=80&minGain=50",
    groups: { Proxy: ["node-1", "node-2"] },
    selected: { Proxy: "node-1" },
    probePlan: (node) => ({ "node-1": { delayMs: 90 }, "node-2": { delayMs: 20 } }[node]),
    store: store7,
  });
  assert.ok(r7.elapsedMs >= 70, `expected elapsed >= 70ms, got ${r7.elapsedMs}`);
  assert.strictEqual(r7.selected.Proxy, "node-2");
  assert.strictEqual(r7.calls.length, 2);

  // 8. 切网连发尾沿防抖：3 次连续触发仅最后 1 次实际测速
  const store8 = {};
  const sharedSelected8 = { Proxy: "node-1" };
  const p8a = runScenario({
    name: "8a. 尾沿防抖-第1次",
    argument: "groups=Proxy&delay=100&minGain=50",
    groups: { Proxy: ["node-1", "node-2"] },
    selected: sharedSelected8,
    probePlan: (node) => ({ "node-1": { delayMs: 90 }, "node-2": { delayMs: 20 } }[node]),
    store: store8,
  });
  await new Promise((res) => setTimeout(res, 25));
  const p8b = runScenario({
    name: "8b. 尾沿防抖-第2次",
    argument: "groups=Proxy&delay=100&minGain=50",
    groups: { Proxy: ["node-1", "node-2"] },
    selected: sharedSelected8,
    probePlan: (node) => ({ "node-1": { delayMs: 90 }, "node-2": { delayMs: 20 } }[node]),
    store: store8,
  });
  await new Promise((res) => setTimeout(res, 25));
  const p8c = runScenario({
    name: "8c. 尾沿防抖-第3次(应生效)",
    argument: "groups=Proxy&delay=100&minGain=50",
    groups: { Proxy: ["node-1", "node-2"] },
    selected: sharedSelected8,
    probePlan: (node) => ({ "node-1": { delayMs: 90 }, "node-2": { delayMs: 20 } }[node]),
    store: store8,
  });
  const [r8a, r8b, r8c] = await Promise.all([p8a, p8b, p8c]);
  assert.strictEqual(r8a.calls.length, 0);
  assert.strictEqual(r8b.calls.length, 0);
  assert.strictEqual(r8c.calls.length, 2);
  assert.strictEqual(r8c.selected.Proxy, "node-2");

  // 9. cooldown 同网络跳过、切换网络立即重测
  const store9 = {};
  const netWifi = { wifi: { ssid: "Home-5G", bssid: "aa:bb:cc" }, v4: { primaryInterface: "en0" } };
  const net5G = { "cellular-data": { radio: "NR" }, v4: { primaryInterface: "pdp_ip0" } };
  const r9a = await runScenario({
    name: "9a. 首次测速记录冷却",
    argument: "groups=Proxy&cooldown=10000&minGain=50",
    groups: { Proxy: ["node-1", "node-2"] },
    selected: { Proxy: "node-1" },
    probePlan: (node) => ({ "node-1": { delayMs: 90 }, "node-2": { delayMs: 20 } }[node]),
    store: store9,
    network: netWifi,
  });
  assert.strictEqual(r9a.calls.length, 2);
  const r9b = await runScenario({
    name: "9b. 同网络冷却期内跳过",
    argument: "groups=Proxy&cooldown=10000&minGain=50",
    groups: { Proxy: ["node-1", "node-2"] },
    selected: { Proxy: "node-2" },
    probePlan: (node) => ({ "node-1": { delayMs: 20 }, "node-2": { delayMs: 90 } }[node]),
    store: store9,
    network: netWifi,
  });
  assert.strictEqual(r9b.calls.length, 0);
  const r9c = await runScenario({
    name: "9c. 切换网络后不受冷却阻断",
    argument: "groups=Proxy&cooldown=10000&minGain=50",
    groups: { Proxy: ["node-1", "node-2"] },
    selected: { Proxy: "node-2" },
    probePlan: (node) => ({ "node-1": { delayMs: 20 }, "node-2": { delayMs: 90 } }[node]),
    store: store9,
    network: net5G,
  });
  assert.strictEqual(r9c.calls.length, 2);
  assert.strictEqual(r9c.selected.Proxy, "node-1");

  // 10. 无 $persistentStore 优雅降级
  const r10 = await runScenario({
    name: "10. 无 persistentStore 优雅降级",
    argument: "groups=Proxy&delay=40&cooldown=5000&minGain=50",
    groups: { Proxy: ["node-1", "node-2"] },
    selected: { Proxy: "node-1" },
    probePlan: (node) => ({ "node-1": { delayMs: 90 }, "node-2": { delayMs: 20 } }[node]),
  });
  assert.strictEqual(r10.calls.length, 2);
  assert.strictEqual(r10.selected.Proxy, "node-2");

  for (const r of [r1, r2, r3, r4, r5, r6, r7, r8a, r8b, r8c, r9a, r9b, r9c, r10]) {
    console.log("PASS:", r.name);
  }
})();
