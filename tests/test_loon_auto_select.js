#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const scriptCode = fs.readFileSync(
  path.join(__dirname, "..", "loon_auto_select.js"),
  "utf8"
);

function runScenario({ name, argument, groups, selected, probePlan }) {
  return new Promise((resolve, reject) => {
    const logs = [];
    const notifications = [];
    const calls = [];
    const currentSelected = { ...selected };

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
        resolve({ name, selected: currentSelected, logs, notifications, calls });
      },
    };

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

  for (const r of [r1, r2, r3, r4, r5, r6]) {
    console.log("PASS:", r.name);
  }
})();
