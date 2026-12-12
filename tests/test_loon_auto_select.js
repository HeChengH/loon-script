#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const scriptCode = fs.readFileSync(
  path.join(__dirname, "..", "loon_auto_select.js"),
  "utf8"
);

// 确定性虚拟时钟，消除真实计时器抖动，并支持精确记录首个 HTTP 探测时刻与长耗时预算模拟
function createVirtualClock(initialTime = 1_700_000_000_000) {
  let now = initialTime;
  let nextId = 1;
  const timers = new Map();

  function setTimer(fn, delay, ...args) {
    const id = nextId++;
    const ms = Math.max(0, Number(delay) || 0);
    timers.set(id, { id, at: now + ms, fn, args });
    return id;
  }

  function clearTimer(id) {
    timers.delete(id);
  }

  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  async function advanceTo(targetTime) {
    await flushMicrotasks();
    while (true) {
      let earliest = null;
      for (const item of timers.values()) {
        if (
          item.at <= targetTime &&
          (!earliest || item.at < earliest.at || (item.at === earliest.at && item.id < earliest.id))
        ) {
          earliest = item;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      now = earliest.at;
      earliest.fn(...earliest.args);
      await flushMicrotasks();
    }
    if (targetTime > now) now = targetTime;
    await flushMicrotasks();
  }

  async function advanceBy(ms) {
    await advanceTo(now + ms);
  }

  async function runAll(maxSteps = 5000) {
    await flushMicrotasks();
    let steps = 0;
    while (timers.size > 0) {
      steps += 1;
      if (steps > maxSteps) {
        throw new Error(`VirtualClock exceeded ${maxSteps} steps`);
      }
      let earliest = null;
      for (const item of timers.values()) {
        if (!earliest || item.at < earliest.at || (item.at === earliest.at && item.id < earliest.id)) {
          earliest = item;
        }
      }
      timers.delete(earliest.id);
      now = earliest.at;
      earliest.fn(...earliest.args);
      await flushMicrotasks();
    }
  }

  function FakeDate(...args) {
    if (args.length === 0) return new Date(now);
    return new Date(...args);
  }
  FakeDate.now = () => now;
  FakeDate.UTC = Date.UTC;
  FakeDate.parse = Date.parse;
  FakeDate.prototype = Date.prototype;

  return {
    now: () => now,
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    advanceBy,
    advanceTo,
    runAll,
    Date: FakeDate,
  };
}

function launchInstance({
  name,
  clock,
  argument,
  groups,
  selected,
  probePlan,
  store,
  storeBehavior,
  configJson,
  getConfigJson,
  network,
  getNetwork,
  clearTimeoutMode = "normal", // "normal" | "missing" | "throw"
  setSelectFails = false,
  onBeforeProbe,
  onSetSelect,
}) {
  const logs = [];
  const notifications = [];
  const calls = [];
  const startedAt = clock.now();
  let doneCount = 0;
  let settled = false;
  let resolveDone;

  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const sandbox = {
    console: { log: (...a) => logs.push(a.join(" ")) },
    setTimeout: clock.setTimeout,
    Date: clock.Date,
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
      getConfig() {
        const obj = getConfigJson ? getConfigJson() : configJson;
        return obj !== undefined ? JSON.stringify(obj) : "{}";
      },
      getSubPolicies(g, cb) {
        if (g in groups) {
          clock.setTimeout(() => cb(JSON.stringify(groups[g])), 5);
        } else {
          clock.setTimeout(() => cb(""), 5);
        }
      },
      getSelectedPolicy(g) {
        return selected[g] || "";
      },
      setSelectPolicy(g, target) {
        if (setSelectFails) return false;
        if (!groups[g] || !groups[g].includes(target)) return false;
        if (onSetSelect) onSetSelect(g, target, clock.now() - startedAt);
        selected[g] = target;
        return true;
      },
    },
    $httpClient: {
      get(opts, cb) {
        const atMs = clock.now() - startedAt;
        calls.push({
          atMs,
          absAt: clock.now(),
          node: opts.node,
          url: opts.url,
          timeout: opts.timeout,
          binary: opts["binary-mode"],
          autoRedirect: opts["auto-redirect"],
          autoCookie: opts["auto-cookie"],
          insecure: opts.insecure,
        });
        if (onBeforeProbe) onBeforeProbe(opts, atMs);
        const m = opts.url.match(/bytes=(\d+)/);
        const bytes = m ? parseInt(m[1], 10) : 0;
        const spec = probePlan(opts.node, bytes, atMs) || { delayMs: 10 };
        if (spec.neverReply) {
          return;
        }
        clock.setTimeout(() => {
          if (spec.err) {
            cb(spec.err, null, null);
          } else {
            cb(
              null,
              { status: spec.status ?? 200, headers: spec.headers || { "content-type": "application/octet-stream" } },
              new Uint8Array(spec.size ?? bytes)
            );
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
      doneCount += 1;
      if (!settled) {
        settled = true;
        resolveDone({
          name,
          selected,
          logs,
          notifications,
          calls,
          doneCount: () => doneCount,
          elapsedMs: clock.now() - startedAt,
          finishedAt: clock.now(),
        });
      }
    },
  };

  if (clearTimeoutMode === "normal") {
    sandbox.clearTimeout = clock.clearTimeout;
  } else if (clearTimeoutMode === "throw") {
    sandbox.clearTimeout = () => {
      throw new Error("clearTimeout unsupported");
    };
  }

  if (store !== undefined) {
    sandbox.$persistentStore = {
      read(k) {
        if (storeBehavior && typeof storeBehavior.shouldReadThrow === "function" && storeBehavior.shouldReadThrow(k)) {
          throw new Error("conditional read boom");
        }
        if (storeBehavior && storeBehavior.readThrows) throw new Error("read boom");
        return k in store ? store[k] : null;
      },
      write(v, k) {
        if (storeBehavior && storeBehavior.writeThrows) throw new Error("write boom");
        if (storeBehavior && storeBehavior.writeReturnsFalse) return false;
        if (v === undefined || v === null) {
          delete store[k];
        } else {
          store[k] = String(v);
        }
        return true;
      },
    };
  }

  if (getNetwork) {
    Object.defineProperty(sandbox, "$network", {
      get: () => getNetwork(),
      enumerable: true,
    });
  } else if (network !== undefined) {
    sandbox.$network = network;
  }

  vm.runInNewContext(scriptCode, sandbox, { filename: "loon_auto_select.js" });
  return {
    name,
    promise: donePromise,
    isDone: () => settled,
    doneCount: () => doneCount,
  };
}

// 统一等待并先同步断言每个实例都恰好完成了一次 $done()，彻底杜绝未完成 Promise 静默退出码 0 的假绿
async function awaitAllDone(clock, handles) {
  await clock.runAll();
  for (const h of handles) {
    assert.strictEqual(h.isDone(), true, `${h.name}: $done() was never called`);
    assert.strictEqual(h.doneCount(), 1, `${h.name}: expected $done() called once, got ${h.doneCount()}`);
  }
  return Promise.all(handles.map((h) => h.promise));
}

async function runSingle(opts) {
  const clock = opts.clock || createVirtualClock();
  const handle = launchInstance({ ...opts, clock });
  const [res] = await awaitAllDone(clock, [handle]);
  return res;
}

(async () => {
  const passed = [];
  const record = (name) => passed.push(name);

  // 1. 正常优选切换 + 校验显式安全 HTTP 选项
  {
    const selected = { Proxy: "node-1" };
    const r = await runSingle({
      name: "1. 正常优选切换与安全请求选项",
      argument: "groups=Proxy&bytes=262144&timeout=4500&ratio=0.7&minGain=80&notify=true",
      groups: { Proxy: ["node-1", "node-2", "node-5"] },
      selected,
      probePlan: (node) => ({
        "node-1": { delayMs: 200 },
        "node-2": { err: "timeout", delayMs: 50 },
        "node-5": { delayMs: 40 },
      }[node]),
    });
    assert.strictEqual(selected.Proxy, "node-5");
    assert.strictEqual(r.notifications.length, 1);
    assert.strictEqual(r.calls[0].binary, true);
    assert.strictEqual(r.calls[0].autoRedirect, false);
    assert.strictEqual(r.calls[0].autoCookie, false);
    assert.strictEqual(r.calls[0].insecure, false);
    record(r.name);
  }

  // 2. 防抖滞回不误切
  {
    const selected = { Proxy: "node-5" };
    const r = await runSingle({
      name: "2. 防抖滞回不误切",
      argument: "groups=Proxy&ratio=0.7&minGain=300",
      groups: { Proxy: ["node-3", "node-5"] },
      selected,
      probePlan: (node) => ({ "node-3": { delayMs: 60 }, "node-5": { delayMs: 80 } }[node]),
    });
    assert.strictEqual(selected.Proxy, "node-5");
    record(r.name);
  }

  // 3. 当前节点失效立刻切
  {
    const selected = { Proxy: "node-1" };
    const r = await runSingle({
      name: "3. 当前节点失效立刻切",
      argument: "groups=Proxy&ratio=0.7&minGain=300",
      groups: { Proxy: ["node-1", "node-5"] },
      selected,
      probePlan: (node) => ({ "node-1": { err: "timeout", delayMs: 30 }, "node-5": { delayMs: 120 } }[node]),
    });
    assert.strictEqual(selected.Proxy, "node-5");
    record(r.name);
  }

  // 4. 极端晚高峰降级 32KB
  {
    const selected = { Proxy: "node-1" };
    const r = await runSingle({
      name: "4. 极端晚高峰降级 32KB",
      argument: "groups=Proxy&bytes=262144&fallbackBytes=32768",
      groups: { Proxy: ["node-1", "node-4", "node-5"] },
      selected,
      probePlan: (node, bytes) => {
        if (bytes === 262144) return { err: "timeout", delayMs: 20 };
        return { "node-1": { err: "timeout", delayMs: 20 }, "node-4": { delayMs: 30 }, "node-5": { delayMs: 90 } }[node];
      },
    });
    assert.strictEqual(selected.Proxy, "node-4");
    record(r.name);
  }

  // 5. 多组缓存复用、过滤与重复组名去重
  {
    const selected = { Proxy: "node-1", CDN: "node-5", ManualDirect: "DIRECT" };
    const r = await runSingle({
      name: "5. 多组缓存复用、过滤与组名去重",
      argument: "groups=Proxy,CDN,Proxy,ManualDirect&minGain=50",
      groups: {
        Proxy: ["node-1", "node-5", "剩余流量: 100GB"],
        CDN: ["DIRECT", "node-5", "node-fast", "官网: example.com"],
        ManualDirect: ["DIRECT", "node-5"],
      },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 180 }, "node-5": { delayMs: 100 }, "node-fast": { delayMs: 20 } }[node]),
    });
    assert.strictEqual(selected.Proxy, "node-5");
    assert.strictEqual(selected.CDN, "node-fast");
    assert.strictEqual(selected.ManualDirect, "DIRECT");
    assert.strictEqual(r.calls.filter((c) => c.node === "node-5").length, 1);
    assert.strictEqual(r.calls.filter((c) => c.node.includes("流量") || c.node.includes("官网")).length, 0);
    record(r.name);
  }

  // 6. 不存在策略组安全退出
  {
    const r = await runSingle({
      name: "6. 不存在策略组安全退出",
      argument: "groups=nonexistent",
      groups: {},
      selected: {},
      probePlan: () => ({ delayMs: 10 }),
    });
    assert.strictEqual(r.calls.length, 0);
    record(r.name);
  }

  // 7. 严格验证首个 HTTP 探测时刻 >= delay
  {
    const store = {};
    const selected = { Proxy: "node-1" };
    const r = await runSingle({
      name: "7. delay 精确延迟首个请求发出时刻",
      argument: "groups=Proxy&delay=4000&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 90 }, "node-2": { delayMs: 20 } }[node]),
      store,
    });
    assert.strictEqual(r.calls.length, 2);
    assert.ok(r.calls[0].atMs >= 4000, `expected first probe >= 4000ms, got ${r.calls[0].atMs}ms`);
    assert.strictEqual(selected.Proxy, "node-2");
    record(r.name);
  }

  // 8. 切网连发尾沿防抖：3 次连发仅最后 1 次实际测速，且所有实例 $done() 严格恰好一次
  {
    const clock = createVirtualClock();
    const store = {};
    const selected = { Proxy: "node-1" };
    const opts = {
      clock,
      argument: "groups=Proxy&delay=4000&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 90 }, "node-2": { delayMs: 20 } }[node]),
      store,
    };
    const h1 = launchInstance({ ...opts, name: "8a" });
    await clock.advanceBy(1000);
    const h2 = launchInstance({ ...opts, name: "8b" });
    await clock.advanceBy(1000);
    const h3 = launchInstance({ ...opts, name: "8c" });
    const [r1, r2, r3] = await awaitAllDone(clock, [h1, h2, h3]);
    assert.strictEqual(r1.calls.length, 0);
    assert.strictEqual(r2.calls.length, 0);
    assert.strictEqual(r3.calls.length, 2);
    assert.strictEqual(selected.Proxy, "node-2");
    record("8. 切网连发尾沿防抖");
  }

  // 9. B2 反例：无 clearTimeout 与 clearTimeout 抛错均正常完成且 $done() 仅调用一次
  for (const mode of ["missing", "throw"]) {
    const selected = { Proxy: "node-1" };
    const r = await runSingle({
      name: `9. clearTimeout=${mode} 兼容且 $done 恰好一次`,
      argument: "groups=Proxy&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 200 }, "node-2": { delayMs: 30 } }[node]),
      clearTimeoutMode: mode,
    });
    assert.strictEqual(selected.Proxy, "node-2");
    record(r.name);
  }

  // 10. H2 + H-R2 反例：仅 SSID/BSSID 构成强网络身份；仅接口名/仅网关/仅蜂窝制式不误冷却；
  // 未知网络测速后清除旧冷却（A -> 未知网 -> 回 A 必须重测）；策略变化使冷却失效
  {
    const clock = createVirtualClock();
    const store = {};
    const selected = { Proxy: "node-1" };

    // 10a. Wi-Fi SSID 健康测速选出 node-2 并写摘要冷却（明文不落盘）
    const rA = await runSingle({
      name: "10a. Wi-Fi SSID 写摘要冷却",
      clock,
      argument: "groups=Proxy&cooldown=15000&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 90 }, "node-2": { delayMs: 20 } }[node]),
      store,
      configJson: { ssid: "SecretHomeWiFi-5G" },
    });
    assert.strictEqual(rA.calls.length, 2);
    assert.strictEqual(selected.Proxy, "node-2");
    for (const v of Object.values(store)) {
      assert.ok(!v.includes("SecretHomeWiFi-5G"), "SSID must not be stored in plaintext");
    }

    // 10b. 2 秒后同 SSID 且策略仍为 node-2 应命中冷却跳过
    await clock.advanceBy(2000);
    const rB = await runSingle({
      name: "10b. 同 SSID 冷却跳过",
      clock,
      argument: "groups=Proxy&cooldown=15000&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: () => ({ delayMs: 10 }),
      store,
      configJson: { ssid: "SecretHomeWiFi-5G" },
    });
    assert.strictEqual(rB.calls.length, 0);

    // 10c. 切至未知网络（即便测速结果仍保持 node-2，未改选择）也必须清除旧网络 A 的冷却
    await clock.advanceBy(2000);
    const rUnknown = await runSingle({
      name: "10c. 未知网络测速清除旧冷却（即使保持原选择）",
      clock,
      argument: "groups=Proxy&cooldown=15000&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 120 }, "node-2": { delayMs: 20 } }[node]),
      store,
      configJson: { ssid: "" },
    });
    assert.strictEqual(rUnknown.calls.length, 2);
    assert.strictEqual(selected.Proxy, "node-2");
    assert.strictEqual(store["loon_auto_select:v2:last:Proxy"], undefined);

    // 10d. 15 秒内返回网络 A，必须重新测速（不能复用旧冷却）
    await clock.advanceBy(2000);
    const rReturnA = await runSingle({
      name: "10d. 短时返回网络 A 必须重测",
      clock,
      argument: "groups=Proxy&cooldown=15000&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 20 }, "node-2": { delayMs: 120 } }[node]),
      store,
      configJson: { ssid: "SecretHomeWiFi-5G" },
    });
    assert.strictEqual(rReturnA.calls.length, 2);
    assert.strictEqual(selected.Proxy, "node-1");

    // 10d2. 同网冷却期内若外部把策略改成了别的节点，冷却必须自动失效并重测
    await clock.advanceBy(1000);
    selected.Proxy = "node-2";
    const rPolicyDrifted = await runSingle({
      name: "10d2. 同网但当前策略偏离冷却记录时自动失效重测",
      clock,
      argument: "groups=Proxy&cooldown=15000&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 20 }, "node-2": { delayMs: 120 } }[node]),
      store,
      configJson: { ssid: "SecretHomeWiFi-5G" },
    });
    assert.strictEqual(rPolicyDrifted.calls.length, 2);
    assert.strictEqual(selected.Proxy, "node-1");

    // 10d3. Low-6：缺少 selected 字段的旧格式冷却记录不得误命中冷却
    const prevRec = JSON.parse(store["loon_auto_select:v2:last:Proxy"]);
    delete prevRec.selected;
    store["loon_auto_select:v2:last:Proxy"] = JSON.stringify(prevRec);
    await clock.advanceBy(1000);
    const rLegacyCooldown = await runSingle({
      name: "10d3. 缺少 selected 的旧格式冷却记录不误命中",
      clock,
      argument: "groups=Proxy&cooldown=15000&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 20 }, "node-2": { delayMs: 120 } }[node]),
      store,
      configJson: { ssid: "SecretHomeWiFi-5G" },
    });
    assert.strictEqual(rLegacyCooldown.calls.length, 2);

    // 10e. 仅相同接口名 en0 或仅相同私网网关 192.168.1.1（无 SSID/BSSID）绝不触发同网误冷却
    for (const [label, netObj] of [
      ["only-iface", { v4: { primaryInterface: "en0" } }],
      ["only-router", { v4: { primaryRouter: "192.168.1.1" } }],
      ["only-radio", { "cellular-data": { radio: "NR" } }],
    ]) {
      const s = {};
      const sel = { Proxy: "node-1" };
      const c = createVirtualClock();
      const first = await runSingle({
        name: `10e-${label}-1`,
        clock: c,
        argument: "groups=Proxy&cooldown=15000&minGain=50",
        groups: { Proxy: ["node-1", "node-2"] },
        selected: sel,
        probePlan: (node) => ({ "node-1": { delayMs: 90 }, "node-2": { delayMs: 20 } }[node]),
        store: s,
        network: netObj,
      });
      await c.advanceBy(1000);
      const second = await runSingle({
        name: `10e-${label}-2`,
        clock: c,
        argument: "groups=Proxy&cooldown=15000&minGain=50",
        groups: { Proxy: ["node-1", "node-2"] },
        selected: sel,
        probePlan: (node) => ({ "node-1": { delayMs: 20 }, "node-2": { delayMs: 90 } }[node]),
        store: s,
        network: netObj,
      });
      assert.strictEqual(first.calls.length, 2);
      assert.strictEqual(second.calls.length, 2, `${label} must not trigger same-net cooldown`);
    }
    record("10. 强网络指纹、未知网络清旧冷却与仅接口/网关不误跳");
  }

  // 11. H3 + M-R6 反例：在途旧任务被新任务取代（含“新任务决定保持原值、旧任务试图切换”的纯 token 检验）
  {
    const clockPure = createVirtualClock();
    const storePure = {};
    const selectedPure = { Proxy: "node-X" };
    const pureSwitches = [];
    const hA = launchInstance({
      name: "11-pure-old",
      clock: clockPure,
      argument: "groups=Proxy&delay=4000&cooldown=15000&timeout=9000&minGain=50",
      groups: { Proxy: ["node-X", "node-Y", "node-Z"] },
      selected: selectedPure,
      probePlan: (node) => ({
        "node-X": { delayMs: 400 },
        "node-Y": { delayMs: 50 },
        "node-Z": { delayMs: 7000 }, // 4.455s 发出，11.455s 返回；若无 token 拦截，A 会把 node-X 切到 node-Y！
      }[node]),
      store: storePure,
      configJson: { ssid: "Net-A" },
      onSetSelect: (g, t) => pureSwitches.push({ by: "A", g, t }),
    });

    // 4.5s 时 A 已发出最后一个探针 node-Z，此时切网 B 启动，并在 ~8.6s 测出 node-X 最快决定保持 node-X！
    await clockPure.advanceBy(4500);
    const hB = launchInstance({
      name: "11-pure-new",
      clock: clockPure,
      argument: "groups=Proxy&delay=4000&cooldown=15000&timeout=4500&minGain=50",
      groups: { Proxy: ["node-X", "node-Y", "node-Z"] },
      selected: selectedPure,
      probePlan: (node) => ({
        "node-X": { delayMs: 20 },
        "node-Y": { delayMs: 200 },
        "node-Z": { delayMs: 300 },
      }[node]),
      store: storePure,
      configJson: { ssid: "Net-B" },
      onSetSelect: (g, t) => pureSwitches.push({ by: "B", g, t }),
    });

    const [rA, rB] = await awaitAllDone(clockPure, [hA, hB]);
    assert.strictEqual(rA.calls.length, 3);
    assert.strictEqual(rB.calls.length, 3);
    // selectedPure 始终保持 node-X，故只有 token 检查能拦住 A 切换到 node-Y！
    assert.strictEqual(selectedPure.Proxy, "node-X", "stale task A must not switch after B kept node-X");
    assert.strictEqual(pureSwitches.length, 0);

    // 11b. 即使新实例 pending 写入失败，只要实时网络指纹已切换为 Net-B，旧实例在切换前复核指纹也能自止
    const clockNet = createVirtualClock();
    const storeNet = {};
    const selectedNet = { Proxy: "node-X" };
    let currentSsid = "Net-A";
    const hOldNet = launchInstance({
      name: "11b-old-net-recheck",
      clock: clockNet,
      argument: "groups=Proxy&delay=4000&cooldown=15000&timeout=9000&minGain=50",
      groups: { Proxy: ["node-X", "node-Y", "node-Z"] },
      selected: selectedNet,
      probePlan: (node) => ({
        "node-X": { delayMs: 400 },
        "node-Y": { delayMs: 50 },
        "node-Z": { delayMs: 7000 },
      }[node]),
      store: storeNet,
      getConfigJson: () => ({ ssid: currentSsid }),
    });
    await clockNet.advanceBy(4500);
    currentSsid = "Net-B";
    const hNewWriteFail = launchInstance({
      name: "11b-new-write-fail",
      clock: clockNet,
      argument: "groups=Proxy&delay=4000&cooldown=15000&timeout=4500&minGain=50",
      groups: { Proxy: ["node-X", "node-Y", "node-Z"] },
      selected: selectedNet,
      probePlan: (node) => ({
        "node-X": { delayMs: 20 },
        "node-Y": { delayMs: 200 },
        "node-Z": { delayMs: 300 },
      }[node]),
      store: storeNet,
      storeBehavior: { writeReturnsFalse: true },
      getConfigJson: () => ({ ssid: currentSsid }),
    });
    await awaitAllDone(clockNet, [hOldNet, hNewWriteFail]);
    assert.strictEqual(selectedNet.Proxy, "node-X", "old task must drop result when live network changed");

    // 11c. High-2：已知 A -> 未知、以及 未知 -> 已知 B（新实例 write=false），旧任务均不得覆盖新选择与冷却
    for (const [label, initialSsid, nextSsid] of [
      ["known-to-unknown", "Net-A", ""],
      ["unknown-to-known", "", "Net-B"],
    ]) {
      const c2 = createVirtualClock();
      const s2 = {};
      const sel2 = { Proxy: "node-X" };
      let liveSsid = initialSsid;
      const h1 = launchInstance({
        name: `11c-old-${label}`,
        clock: c2,
        argument: "groups=Proxy&delay=4000&cooldown=15000&timeout=9000&minGain=50",
        groups: { Proxy: ["node-X", "node-Y", "node-Z"] },
        selected: sel2,
        probePlan: (node) => ({
          "node-X": { delayMs: 400 },
          "node-Y": { delayMs: 50 },
          "node-Z": { delayMs: 7000 },
        }[node]),
        store: s2,
        getConfigJson: () => ({ ssid: liveSsid }),
      });
      await c2.advanceBy(4500);
      liveSsid = nextSsid;
      const h2 = launchInstance({
        name: `11c-new-${label}`,
        clock: c2,
        argument: "groups=Proxy&delay=4000&cooldown=15000&timeout=4500&minGain=50",
        groups: { Proxy: ["node-X", "node-Y", "node-Z"] },
        selected: sel2,
        probePlan: (node) => ({
          "node-X": { delayMs: 20 },
          "node-Y": { delayMs: 200 },
          "node-Z": { delayMs: 300 },
        }[node]),
        store: s2,
        storeBehavior: { writeReturnsFalse: true },
        getConfigJson: () => ({ ssid: liveSsid }),
      });
      await awaitAllDone(c2, [h1, h2]);
      assert.strictEqual(sel2.Proxy, "node-X", `${label}: stale task overwrote choice`);
      if (label === "known-to-unknown") {
        assert.strictEqual(s2["loon_auto_select:v2:last:Proxy"], undefined, "must not write Net-A cooldown after moving to unknown");
      }
    }

    // 11d. High-1：旧实例在 finally 释放租期时发生一次 read 异常，绝不得覆盖新实例 pending 导致新实例被误取消
    {
      const c3 = createVirtualClock();
      const s3 = {};
      const sel3 = { Proxy: "node-1" };
      let oldReadCount = 0;
      const hOldFailRead = launchInstance({
        name: "11d-old-release-read-throw",
        clock: c3,
        argument: "groups=Proxy&delay=4000&minGain=50",
        groups: { Proxy: ["node-1", "node-2"] },
        selected: sel3,
        probePlan: (node) => ({ "node-1": { delayMs: 120 }, "node-2": { delayMs: 20 } }[node]),
        store: s3,
        storeBehavior: {
          shouldReadThrow() {
            oldReadCount += 1;
            // 第一次 read 在等待结束后确认被取代，第二次（若存在）模拟 finally 释放租期时读取异常
            return oldReadCount >= 2;
          },
        },
      });
      await c3.advanceBy(1000);
      const hNewValid = launchInstance({
        name: "11d-new-valid",
        clock: c3,
        argument: "groups=Proxy&delay=4000&minGain=50",
        groups: { Proxy: ["node-1", "node-2"] },
        selected: sel3,
        probePlan: (node) => ({ "node-1": { delayMs: 120 }, "node-2": { delayMs: 20 } }[node]),
        store: s3,
      });
      const [rOld3, rNew3] = await awaitAllDone(c3, [hOldFailRead, hNewValid]);
      assert.strictEqual(rOld3.calls.length, 0);
      assert.strictEqual(rNew3.calls.length, 2, "new instance must not be canceled by old release read error");
      assert.strictEqual(sel3.Proxy, "node-2");
    }
    record("11. 在途旧任务纯 token 拦截、跨已知/未知网指纹复核与释放租期正向所有权保护");
  }

  // 12. H4 反例：$persistentStore.write 返回 false 或抛异常时，唯一有效任务不自杀取消
  for (const [label, storeBehavior] of [
    ["write=false", { writeReturnsFalse: true }],
    ["write=throw", { writeThrows: true }],
  ]) {
    const store = {
      "loon_auto_select:v2:pending:Proxy": JSON.stringify({
        token: "stale-old-token",
        mode: "debounce",
        state: "finished",
        waitUntil: 0,
        leaseUntil: 0,
        ts: 1,
      }),
    };
    const selected = { Proxy: "node-1" };
    const r = await runSingle({
      name: `12. Store ${label} 时不被历史旧标记误取消`,
      argument: "groups=Proxy&delay=4000&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 120 }, "node-2": { delayMs: 20 } }[node]),
      store,
      storeBehavior,
    });
    assert.strictEqual(r.calls.length, 2);
    assert.strictEqual(selected.Proxy, "node-2");
    record(r.name);
  }

  // 13. H5 + M-R4 反例：全员失败、健康 cron、以及 setSelectPolicy=false 均不写冷却
  {
    const clock = createVirtualClock();
    const store = {};
    const selected = { Proxy: "n1" };
    const sixNodes = ["n1", "n2", "n3", "n4", "n5", "n6"];

    // 13a. 健康 cron (cooldown=0) 不写冷却
    const rCronOk = await runSingle({
      name: "13a. 健康 cron 不写冷却",
      clock,
      argument: "groups=Proxy&minGain=50",
      groups: { Proxy: sixNodes },
      selected,
      probePlan: (node) => ({ n1: { delayMs: 200 }, n2: { delayMs: 30 } }[node] || { delayMs: 150 }),
      store,
      configJson: { ssid: "Office-WiFi" },
    });
    assert.strictEqual(rCronOk.calls.length, 6);
    assert.strictEqual(store["loon_auto_select:v2:last:Proxy"], undefined);

    // 13a2. 全员主+降级双轮失败（即使启用 cooldown=15000）绝不写长冷却
    await clock.advanceBy(1000);
    selected.Proxy = "n1";
    const rAllFail = await runSingle({
      name: "13a2. 全员主+降级失败不写冷却",
      clock,
      argument: "groups=Proxy&delay=4000&cooldown=15000&bytes=262144&fallbackBytes=32768&timeout=4500",
      groups: { Proxy: sixNodes },
      selected,
      probePlan: () => ({ err: "timeout", delayMs: 100 }),
      store,
      configJson: { ssid: "Office-WiFi" },
    });
    assert.strictEqual(rAllFail.calls.length, 12);
    assert.strictEqual(store["loon_auto_select:v2:last:Proxy"], undefined);

    // 13b. 原节点失效且 setSelectPolicy 返回 false 时，禁止写健康冷却
    await clock.advanceBy(1000);
    selected.Proxy = "n1";
    const rRejectSwitch = await runSingle({
      name: "13b. 切换失败禁止写冷却",
      clock,
      argument: "groups=Proxy&delay=4000&cooldown=15000&minGain=50",
      groups: { Proxy: sixNodes },
      selected,
      probePlan: (node) => ({ n1: { err: "timeout", delayMs: 50 }, n2: { delayMs: 30 } }[node] || { delayMs: 100 }),
      store,
      configJson: { ssid: "Office-WiFi" },
      setSelectFails: true,
    });
    assert.strictEqual(rRejectSwitch.calls.length, 6);
    assert.strictEqual(selected.Proxy, "n1");
    assert.strictEqual(store["loon_auto_select:v2:last:Proxy"], undefined);

    // 13c. 1 秒后同网重试必须执行（未被失败切换阻断）
    await clock.advanceBy(1000);
    const rRetry = await runSingle({
      name: "13c. 切换失败后同网立即允许重试",
      clock,
      argument: "groups=Proxy&delay=4000&cooldown=15000&minGain=50",
      groups: { Proxy: sixNodes },
      selected,
      probePlan: (node) => ({ n1: { err: "timeout", delayMs: 50 }, n2: { delayMs: 30 } }[node] || { delayMs: 100 }),
      store,
      configJson: { ssid: "Office-WiFi" },
    });
    assert.strictEqual(rRetry.calls.length, 6);
    assert.strictEqual(selected.Proxy, "n2");
    assert.ok(store["loon_auto_select:v2:last:Proxy"], "successful switch should write cooldown");
    record("13. 健康 cron、全失败与 setSelectPolicy=false 均不污染冷却");
  }

  // 14. H6 + Low 反例：6/8 节点预算兜底，且 maxTime=10000&delay=30000 退出后释放租期不阻塞 cron
  {
    const clock6 = createVirtualClock();
    const r6 = await runSingle({
      name: "14a. 6节点双轮全JS-guard在80s预算内收尾",
      clock: clock6,
      argument: "groups=Proxy&delay=4000&timeout=4500&maxTime=80000",
      groups: { Proxy: ["n1", "n2", "n3", "n4", "n5", "n6"] },
      selected: { Proxy: "n1" },
      probePlan: () => ({ neverReply: true }),
    });
    assert.strictEqual(r6.calls.length, 12);
    assert.ok(r6.elapsedMs <= 80000);

    const clock8 = createVirtualClock();
    const r8 = await runSingle({
      name: "14b. 8节点全挂死在80s内优雅止损",
      clock: clock8,
      argument: "groups=Proxy&delay=4000&timeout=4500&maxTime=80000",
      groups: { Proxy: ["n1", "n2", "n3", "n4", "n5", "n6", "n7", "n8"] },
      selected: { Proxy: "n1" },
      probePlan: () => ({ neverReply: true }),
    });
    assert.ok(r8.elapsedMs <= 80000);
    assert.ok(r8.calls.length < 16);

    // 14c. maxTime=10000&delay=30000 截断退出后，租期已释放，紧接着 cron 正常测速
    const clockTight = createVirtualClock();
    const storeTight = {};
    const selTight = { Proxy: "n1" };
    const rTight = await runSingle({
      name: "14c-tight-budget",
      clock: clockTight,
      argument: "groups=Proxy&maxTime=10000&delay=30000&minGain=50",
      groups: { Proxy: ["n1", "n2"] },
      selected: selTight,
      probePlan: () => ({ delayMs: 20 }),
      store: storeTight,
    });
    assert.strictEqual(rTight.calls.length, 0);
    await clockTight.advanceBy(100);
    const rCronAfter = await runSingle({
      name: "14c-cron-after-release",
      clock: clockTight,
      argument: "groups=Proxy&minGain=50",
      groups: { Proxy: ["n1", "n2"] },
      selected: selTight,
      probePlan: (n) => ({ n1: { delayMs: 120 }, n2: { delayMs: 20 } }[n]),
      store: storeTight,
    });
    assert.strictEqual(rCronAfter.calls.length, 2);
    assert.strictEqual(selTight.Proxy, "n2");
    record("14. 统一时间预算与短预算截断释放租期");
  }

  // 15. M7 + M-R5 反例：切网任务在 waiting 和 running 阶段，cron 均主动让路不打断
  {
    const clock = createVirtualClock();
    const store = {};
    const selected = { GroupA: "a1", GroupB: "b1" };
    const groups = { GroupA: ["a1", "a2"], GroupB: ["b1", "b2"] };

    const hNet = launchInstance({
      name: "15a-net-running",
      clock,
      argument: "groups=GroupA&delay=4000&minGain=50",
      groups,
      selected,
      probePlan: (node) => ({ a1: { delayMs: 500 }, a2: { delayMs: 40 }, b1: { delayMs: 200 }, b2: { delayMs: 30 } }[node]),
      store,
    });

    // 15a. waiting 阶段（1s）触发 cron：必须对 GroupA 让路、正常测 GroupB
    await clock.advanceBy(1000);
    const hCronWaiting = launchInstance({
      name: "15b-cron-yields-to-waiting-net",
      clock,
      argument: "groups=GroupA,GroupB&minGain=50",
      groups,
      selected,
      probePlan: (node) => ({ a1: { err: "timeout", delayMs: 10 }, a2: { err: "timeout", delayMs: 10 }, b1: { delayMs: 200 }, b2: { delayMs: 30 } }[node]),
      store,
    });

    // 15b. running 阶段（4.1s）再次触发 cron：同样必须对 GroupA 让路、不打断正在测速的切网任务
    await clock.advanceBy(3100);
    const hCronRunning = launchInstance({
      name: "15c-cron-yields-to-running-net",
      clock,
      argument: "groups=GroupA,GroupB&minGain=50",
      groups,
      selected,
      probePlan: (node) => ({ a1: { err: "timeout", delayMs: 10 }, a2: { err: "timeout", delayMs: 10 }, b1: { delayMs: 200 }, b2: { delayMs: 30 } }[node]),
      store,
    });

    const [rNet, rCronW, rCronR] = await awaitAllDone(clock, [hNet, hCronWaiting, hCronRunning]);
    assert.strictEqual(rCronW.calls.filter((c) => c.node.startsWith("a")).length, 0);
    assert.strictEqual(rCronW.calls.filter((c) => c.node.startsWith("b")).length, 2);
    assert.strictEqual(rCronR.calls.filter((c) => c.node.startsWith("a")).length, 0);
    assert.strictEqual(rNet.calls.filter((c) => c.node.startsWith("a")).length, 2);
    assert.strictEqual(selected.GroupA, "a2");
    assert.strictEqual(selected.GroupB, "b2");
    record("15. cron 对 waiting 和 running 阶段切网任务均让路且按组独立协调");
  }

  // 16. H-R3 + M8 反例：单组测速期间手动切 DIRECT，以及多组共享缓存时组 A 测速期间用户修改组 B 均不被覆盖
  {
    const selectedSingle = { Proxy: "node-1" };
    let switchedManually = false;
    await runSingle({
      name: "16a. 单组测速期间手动切 DIRECT",
      argument: "groups=Proxy&minGain=50",
      groups: { Proxy: ["DIRECT", "node-1", "node-2"] },
      selected: selectedSingle,
      probePlan: (node) => ({ "node-1": { delayMs: 200 }, "node-2": { delayMs: 20 } }[node]),
      onBeforeProbe(opts) {
        if (opts.node === "node-2" && !switchedManually) {
          switchedManually = true;
          selectedSingle.Proxy = "DIRECT";
        }
      },
    });
    assert.strictEqual(selectedSingle.Proxy, "DIRECT");

    // 16b. H-R3 多组共享缓存：组 A 测速期间用户将组 B 从 node-1 手动改为 node-manual，组 B 复测绝不覆盖
    const selectedMulti = { GroupA: "node-1", GroupB: "node-1" };
    let changedB = false;
    const rMulti = await runSingle({
      name: "16b. 多组共享缓存不覆盖测速期间用户手动修改的后序组",
      argument: "groups=GroupA,GroupB&minGain=50",
      groups: {
        GroupA: ["node-1", "node-fast"],
        GroupB: ["node-1", "node-manual", "node-fast"],
      },
      selected: selectedMulti,
      probePlan: (node) => ({
        "node-1": { delayMs: 300 },
        "node-manual": { delayMs: 250 },
        "node-fast": { delayMs: 20 },
      }[node]),
      onBeforeProbe(opts) {
        if (opts.node === "node-fast" && !changedB) {
          changedB = true;
          selectedMulti.GroupB = "node-manual";
        }
      },
    });
    assert.strictEqual(selectedMulti.GroupA, "node-fast");
    assert.strictEqual(selectedMulti.GroupB, "node-manual", "GroupB manual selection during GroupA probe was overwritten");
    assert.strictEqual(rMulti.calls.filter((c) => c.node === "node-manual").length, 0);
    record("16. 单组及多组共享缓存均严格保护用户手动选择");
  }

  // 17. L3 反例：非法百分号编码与尾随垃圾数字严格校验不崩溃
  {
    const selected = { Proxy: "node-1" };
    const r = await runSingle({
      name: "17. 非法编码与尾随垃圾参数严格校验不崩溃",
      argument: "groups=Proxy&delay=4000abc&timeout=1500xyz&exclude=%E0%A4%A&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 120 }, "node-2": { delayMs: 20 } }[node]),
    });
    assert.ok(r.calls[0].atMs < 100);
    assert.strictEqual(selected.Proxy, "node-2");
    record(r.name);
  }

  // 18. L5 + L6 + Low 反例：89%/90%/100% 残包边界、HTML 劫持页淘汰与超时宽限窗口严格淘汰（5000ms > 4500ms）
  {
    const selected = { Proxy: "node-89" };
    const r = await runSingle({
      name: "18. 89%/90% 残包边界、HTML 劫持页与超 4500ms 延迟响应严格淘汰",
      argument: "groups=Proxy&bytes=10000&timeout=4500&minGain=10",
      groups: { Proxy: ["node-89", "node-html", "node-slow-5s", "node-90", "node-100"] },
      selected,
      probePlan: (node) => ({
        "node-89": { delayMs: 10, size: 8999 },
        "node-html": { delayMs: 10, size: 20000, headers: { "Content-Type": "text/html; charset=utf-8" } },
        "node-slow-5s": { delayMs: 5000, size: 10000 }, // 超过 timeout=4500 但在 JS guard 6000ms 之前返回，必须淘汰
        "node-90": { delayMs: 30, size: 9000 },
        "node-100": { delayMs: 80, size: 10000 },
      }[node]),
    });
    assert.strictEqual(selected.Proxy, "node-90");
    // 单独验证仅有超 4500ms 响应时全员淘汰不选中
    const selSlow = { Proxy: "only-slow" };
    await runSingle({
      name: "18b. 5000ms 响应不得通过 4500ms 超时门槛",
      argument: "groups=Proxy&bytes=10000&fallbackBytes=10000&timeout=4500",
      groups: { Proxy: ["only-slow", "other-slow"] },
      selected: selSlow,
      probePlan: (node) => ({
        "only-slow": { delayMs: 5200, size: 10000 },
        "other-slow": { delayMs: 4800, size: 10000 },
      }[node]),
    });
    assert.strictEqual(selSlow.Proxy, "only-slow");
    record(r.name);
  }

  // 19. 无 $persistentStore 优雅降级
  {
    const selected = { Proxy: "node-1" };
    const r = await runSingle({
      name: "19. 无 persistentStore 优雅降级",
      argument: "groups=Proxy&delay=40&cooldown=5000&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 90 }, "node-2": { delayMs: 20 } }[node]),
    });
    assert.strictEqual(r.calls.length, 2);
    assert.strictEqual(selected.Proxy, "node-2");
    record(r.name);
  }

  for (const name of passed) {
    console.log("PASS:", name);
  }
  console.log(`ALL ${passed.length} SCENARIOS PASSED`);
})();
