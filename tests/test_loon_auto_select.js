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
        if (item.at <= targetTime && (!earliest || item.at < earliest.at || (item.at === earliest.at && item.id < earliest.id))) {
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
  network,
  clearTimeoutMode = "normal", // "normal" | "missing" | "throw"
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
        return configJson !== undefined ? JSON.stringify(configJson) : "{}";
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
          // 模拟底层连接完全挂死，由 JS guard 超时接管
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
  // clearTimeoutMode === "missing" 时不注入 clearTimeout

  if (store !== undefined) {
    sandbox.$persistentStore = {
      read(k) {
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

  if (network !== undefined) {
    sandbox.$network = network;
  }

  vm.runInNewContext(scriptCode, sandbox, { filename: "loon_auto_select.js" });
  return {
    promise: donePromise,
    isDone: () => settled,
    doneCount: () => doneCount,
  };
}

async function runSingle(opts) {
  const clock = opts.clock || createVirtualClock();
  const handle = launchInstance({ ...opts, clock });
  await clock.runAll();
  assert.strictEqual(handle.isDone(), true, `${opts.name}: $done() was never called`);
  const res = await handle.promise;
  assert.strictEqual(handle.doneCount(), 1, `${opts.name}: expected $done() called once, got ${handle.doneCount()}`);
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

  // 7. 严格验证首个 HTTP 探测时刻 >= delay（消除原测试假绿）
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

  // 8. 切网连发尾沿防抖：3 次连发仅最后 1 次实际测速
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
    await clock.runAll();
    const [r1, r2, r3] = await Promise.all([h1.promise, h2.promise, h3.promise]);
    assert.strictEqual(r1.calls.length, 0);
    assert.strictEqual(r2.calls.length, 0);
    assert.strictEqual(r3.calls.length, 2);
    assert.strictEqual(selected.Proxy, "node-2");
    assert.strictEqual(h1.doneCount(), 1);
    assert.strictEqual(h2.doneCount(), 1);
    assert.strictEqual(h3.doneCount(), 1);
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

  // 10. H2 + L4 反例：优先使用 $config.getConfig().ssid，明文不落盘；未知网络/仅蜂窝制式返回 null 不误冷却
  {
    const clock = createVirtualClock();
    const store = {};
    const selected = { Proxy: "node-1" };
    const rA = await runSingle({
      name: "10a. Wi-Fi SSID 测速写入摘要冷却",
      clock,
      argument: "groups=Proxy&cooldown=15000&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 90 }, "node-2": { delayMs: 20 } }[node]),
      store,
      configJson: { ssid: "SecretHomeWiFi-5G" },
    });
    assert.strictEqual(rA.calls.length, 2);
    // 确认落盘中不含明文 SSID
    for (const v of Object.values(store)) {
      assert.ok(!v.includes("SecretHomeWiFi-5G"), "SSID must not be stored in plaintext");
    }

    // 5 秒后同 SSID 应跳过
    await clock.advanceBy(5000);
    const rB = await runSingle({
      name: "10b. 同 SSID 冷却期内跳过",
      clock,
      argument: "groups=Proxy&cooldown=15000&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 20 }, "node-2": { delayMs: 90 } }[node]),
      store,
      configJson: { ssid: "SecretHomeWiFi-5G" },
    });
    assert.strictEqual(rB.calls.length, 0);

    // 切到未知网络（空 ssid 且无 $network）必须重测，绝不误判同网
    await clock.advanceBy(1000);
    const rC = await runSingle({
      name: "10c. 未知网络切网立即重测且不写同网冷却",
      clock,
      argument: "groups=Proxy&cooldown=15000&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 20 }, "node-2": { delayMs: 90 } }[node]),
      store,
      configJson: { ssid: "" },
    });
    assert.strictEqual(rC.calls.length, 2);
    assert.strictEqual(selected.Proxy, "node-1");

    // 连续两次未知网络（或仅有 cellular-data.radio 无接口信息）也不应互相冷却
    await clock.advanceBy(1000);
    const rD = await runSingle({
      name: "10d. 连续未知网络/仅蜂窝制式不触发误冷却",
      clock,
      argument: "groups=Proxy&cooldown=15000&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 90 }, "node-2": { delayMs: 20 } }[node]),
      store,
      configJson: {},
      network: { "cellular-data": { radio: "NR" } },
    });
    assert.strictEqual(rD.calls.length, 2);
    assert.strictEqual(selected.Proxy, "node-2");
    record("10. Loon 官方 $config.getConfig().ssid 冷却、摘要保护与未知网络不误跳过");
  }

  // 11. H3 反例：已开始测速的旧任务绝不覆盖新网络选择与冷却（精确复现 Codex 时序）
  {
    const clock = createVirtualClock();
    const store = {};
    const selected = { Proxy: "node-X" };

    // 任务 A 在旧网络启动：node-X 2000ms，node-Y 6000ms（极慢但在 A 中更优？给 node-X 超时、node-Y 6000ms）
    const hA = launchInstance({
      name: "11a. 旧网络在途任务",
      clock,
      argument: "groups=Proxy&delay=4000&cooldown=15000&timeout=7000&minGain=50",
      groups: { Proxy: ["node-X", "node-Y", "node-Z"] },
      selected,
      probePlan: (node) => ({
        "node-X": { err: "timeout", delayMs: 4000 },
        "node-Y": { delayMs: 3900 },
        "node-Z": { delayMs: 6000 },
      }[node]),
      store,
      configJson: { ssid: "Net-A" },
    });

    // 4.2s 时 A 正在测第一个节点，此时切网 B 触发任务 B
    await clock.advanceBy(4200);
    const hB = launchInstance({
      name: "11b. 新网络任务",
      clock,
      argument: "groups=Proxy&delay=4000&cooldown=15000&timeout=4500&minGain=50",
      groups: { Proxy: ["node-X", "node-Y", "node-Z"] },
      selected,
      probePlan: (node) => ({
        "node-X": { delayMs: 200 },
        "node-Y": { delayMs: 250 },
        "node-Z": { delayMs: 30 },
      }[node]),
      store,
      configJson: { ssid: "Net-B" },
    });

    await clock.runAll();
    const [rA, rB] = await Promise.all([hA.promise, hB.promise]);
    // A 检测到被 B 取代，应中途停止（未测完后续节点，绝不覆盖 B 的选择 node-Z）
    assert.strictEqual(selected.Proxy, "node-Z", `expected node-Z, got ${selected.Proxy}`);
    assert.ok(rA.calls.length < 3, `old task A should abort early, calls=${rA.calls.length}`);
    assert.strictEqual(rB.calls.length, 3);
    // 验证冷却记录属于 Net-B，未被 A 覆盖成 Net-A
    const rVerifyB = await runSingle({
      name: "11c. 验证 Net-B 冷却未被 A 覆盖",
      clock,
      argument: "groups=Proxy&cooldown=15000&minGain=50",
      groups: { Proxy: ["node-X", "node-Y", "node-Z"] },
      selected,
      probePlan: () => ({ delayMs: 10 }),
      store,
      configJson: { ssid: "Net-B" },
    });
    assert.strictEqual(rVerifyB.calls.length, 0);

    // 11d. 最后一个探针正在飞行中时 B 已完成切换，A 探针返回后在 setSelectPolicy 前必须被拦截
    const clock2 = createVirtualClock();
    const store2 = {};
    const selected2 = { Proxy: "node-X" };
    const hA2 = launchInstance({
      name: "11d-old",
      clock: clock2,
      argument: "groups=Proxy&delay=4000&cooldown=15000&timeout=9000&minGain=50",
      groups: { Proxy: ["node-X", "node-Y", "node-Z"] },
      selected: selected2,
      probePlan: (node) => ({
        "node-X": { delayMs: 200 },
        "node-Y": { delayMs: 100 },
        "node-Z": { delayMs: 8000 }, // 最后一个探针极慢返回
      }[node]),
      store: store2,
      configJson: { ssid: "Net-A" },
    });
    // 4.4s 时 A 已进入最后一个节点 node-Z 的飞行中，此时 B 切网启动并在 ~8.5s 选出 node-Z
    await clock2.advanceBy(4400);
    const hB2 = launchInstance({
      name: "11d-new",
      clock: clock2,
      argument: "groups=Proxy&delay=4000&cooldown=15000&timeout=4500&minGain=50",
      groups: { Proxy: ["node-X", "node-Y", "node-Z"] },
      selected: selected2,
      probePlan: (node) => ({
        "node-X": { delayMs: 200 },
        "node-Y": { delayMs: 250 },
        "node-Z": { delayMs: 30 },
      }[node]),
      store: store2,
      configJson: { ssid: "Net-B" },
    });
    await clock2.runAll();
    const [rA2] = await Promise.all([hA2.promise, hB2.promise]);
    assert.strictEqual(rA2.calls.length, 3);
    assert.strictEqual(selected2.Proxy, "node-Z", `old task A2 overwrote B2 choice with ${selected2.Proxy}`);
    record("11. 在途旧任务（探测前与切换前）检测到新触发后立刻中止，绝不覆盖新网络选择与冷却");
  }

  // 12. H4 反例：$persistentStore.write 返回 false 或抛异常时，唯一有效任务不自杀取消
  for (const [label, storeBehavior] of [
    ["write=false", { writeReturnsFalse: true }],
    ["write=throw", { writeThrows: true }],
  ]) {
    const store = {
      "loon_auto_select:v2:pending:Proxy": JSON.stringify({ token: "stale-old-token", mode: "debounce", waitUntil: 0, ts: 1 }),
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

  // 13. H5 反例：全员失败不写长冷却，且 cooldown=0 的 cron 不污染 network-changed 冷却
  {
    const clock = createVirtualClock();
    const store = {};
    const selected = { Proxy: "node-1" };
    const sixNodes = ["n1", "n2", "n3", "n4", "n5", "n6"];

    // cron (cooldown=0) 六节点主+降级全失败
    const rCron = await runSingle({
      name: "13a. cron 全失败",
      clock,
      argument: "groups=Proxy&bytes=262144&fallbackBytes=32768&timeout=4500",
      groups: { Proxy: sixNodes },
      selected,
      probePlan: () => ({ err: "timeout", delayMs: 100 }),
      store,
      configJson: { ssid: "Office-WiFi" },
    });
    assert.strictEqual(rCron.calls.length, 12);
    assert.strictEqual(store["loon_auto_select:v2:last:Proxy"], undefined);

    // 1 秒后切网恢复（含 cooldown=15000），必须正常测速
    await clock.advanceBy(1000);
    const rNet1 = await runSingle({
      name: "13b. network-changed 全失败也不写长冷却",
      clock,
      argument: "groups=Proxy&delay=4000&cooldown=15000&bytes=262144&fallbackBytes=32768&timeout=4500",
      groups: { Proxy: sixNodes },
      selected,
      probePlan: () => ({ err: "timeout", delayMs: 100 }),
      store,
      configJson: { ssid: "Office-WiFi" },
    });
    assert.strictEqual(rNet1.calls.length, 12);
    assert.strictEqual(store["loon_auto_select:v2:last:Proxy"], undefined);

    // 紧接着 1 秒后网络恢复，再触发 network-changed 必须立即允许测速并切换
    await clock.advanceBy(1000);
    selected.Proxy = "n1";
    const rNet2 = await runSingle({
      name: "13c. 网络恢复后立即允许重测",
      clock,
      argument: "groups=Proxy&delay=4000&cooldown=15000&minGain=50",
      groups: { Proxy: sixNodes },
      selected,
      probePlan: (node) => ({ n1: { delayMs: 200 }, n2: { delayMs: 30 } }[node] || { delayMs: 150 }),
      store,
      configJson: { ssid: "Office-WiFi" },
    });
    assert.strictEqual(rNet2.calls.length, 6);
    assert.strictEqual(selected.Proxy, "n2");
    assert.ok(store["loon_auto_select:v2:last:Proxy"], "healthy run should write cooldown");
    record("13. 全员失败不写长冷却且 cron 不污染切网冷却");
  }

  // 14. H6 反例：6 节点双轮全 JS guard 超时在 maxTime=80000 下完成；8 节点全挂死在 maxTime=80000 内优雅止损
  {
    const clock6 = createVirtualClock();
    const sixNodes = ["n1", "n2", "n3", "n4", "n5", "n6"];
    const r6 = await runSingle({
      name: "14a. 6节点双轮全JS-guard仍在80s预算内收尾",
      clock: clock6,
      argument: "groups=Proxy&delay=4000&timeout=4500&maxTime=80000",
      groups: { Proxy: sixNodes },
      selected: { Proxy: "n1" },
      probePlan: () => ({ neverReply: true }),
    });
    assert.strictEqual(r6.calls.length, 12);
    assert.ok(r6.elapsedMs <= 80000, `6-node worst case exceeded 80000ms: ${r6.elapsedMs}ms`);

    const clock8 = createVirtualClock();
    const eightNodes = ["n1", "n2", "n3", "n4", "n5", "n6", "n7", "n8"];
    const r8 = await runSingle({
      name: "14b. 8节点全挂死被统一预算80s兜底并正常$done",
      clock: clock8,
      argument: "groups=Proxy&delay=4000&timeout=4500&maxTime=80000",
      groups: { Proxy: eightNodes },
      selected: { Proxy: "n1" },
      probePlan: () => ({ neverReply: true }),
    });
    assert.ok(r8.elapsedMs <= 80000, `8-node worst case exceeded 80000ms: ${r8.elapsedMs}ms`);
    assert.ok(r8.calls.length < 16, `expected budget cutoff before 16 calls, got ${r8.calls.length}`);
    record("14. 统一执行时间预算确保 6/8 节点最坏场景均在 80s 内优雅结束");
  }

  // 15. M7 反例：cron 不打断等待中的切网任务；按组独立协调不互相干扰
  {
    const clock = createVirtualClock();
    const store = {};
    const selected = { GroupA: "a1", GroupB: "b1" };
    const groups = { GroupA: ["a1", "a2"], GroupB: ["b1", "b2"] };

    const hNet = launchInstance({
      name: "15a. GroupA 切网等待中",
      clock,
      argument: "groups=GroupA&delay=4000&minGain=50",
      groups,
      selected,
      probePlan: (node) => ({ a1: { delayMs: 200 }, a2: { delayMs: 30 }, b1: { delayMs: 200 }, b2: { delayMs: 30 } }[node]),
      store,
    });
    await clock.advanceBy(1000);

    // 1 秒后 cron 同时托管 GroupA,GroupB：应跳过 GroupA 让路给切网任务，但正常完成 GroupB
    const hCron = launchInstance({
      name: "15b. cron 对 GroupA 让路、正常测 GroupB",
      clock,
      argument: "groups=GroupA,GroupB&minGain=50",
      groups,
      selected,
      probePlan: (node) => ({ a1: { delayMs: 200 }, a2: { delayMs: 30 }, b1: { delayMs: 200 }, b2: { delayMs: 30 } }[node]),
      store,
    });

    await clock.runAll();
    const [rNet, rCron] = await Promise.all([hNet.promise, hCron.promise]);
    assert.strictEqual(rCron.calls.filter((c) => c.node.startsWith("a")).length, 0);
    assert.strictEqual(rCron.calls.filter((c) => c.node.startsWith("b")).length, 2);
    assert.strictEqual(rNet.calls.filter((c) => c.node.startsWith("a")).length, 2);
    assert.strictEqual(selected.GroupA, "a2");
    assert.strictEqual(selected.GroupB, "b2");
    record("15. cron 不打断等待中切网任务且按组独立协调");
  }

  // 16. M8 反例：测速期间用户手动切换为 DIRECT，测速结束后不覆盖
  {
    const selected = { Proxy: "node-1" };
    let switchedManually = false;
    const r = await runSingle({
      name: "16. 测速期间用户手动切至 DIRECT 不被覆盖",
      argument: "groups=Proxy&minGain=50",
      groups: { Proxy: ["DIRECT", "node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 200 }, "node-2": { delayMs: 20 } }[node]),
      onBeforeProbe(opts) {
        if (opts.node === "node-2" && !switchedManually) {
          switchedManually = true;
          selected.Proxy = "DIRECT";
        }
      },
    });
    assert.strictEqual(selected.Proxy, "DIRECT");
    record(r.name);
  }

  // 17. L3 反例：非法百分号编码与尾随垃圾数字不抛异常且安全结束
  {
    const selected = { Proxy: "node-1" };
    const r = await runSingle({
      name: "17. 非法编码与尾随垃圾参数严格校验不崩溃",
      argument: "groups=Proxy&delay=4000abc&timeout=1500xyz&exclude=%E0%A4%A&minGain=50",
      groups: { Proxy: ["node-1", "node-2"] },
      selected,
      probePlan: (node) => ({ "node-1": { delayMs: 120 }, "node-2": { delayMs: 20 } }[node]),
    });
    // delay=4000abc 被拒绝，应回退默认 0ms（首个请求在 5ms getSubPolicies 后立即发出）
    assert.ok(r.calls[0].atMs < 100, `invalid delay should be ignored, got first call at ${r.calls[0].atMs}ms`);
    assert.strictEqual(selected.Proxy, "node-2");
    record(r.name);
  }

  // 18. L5 + L6 反例：89% 残包淘汰、90% 通过、text/html 劫持页淘汰
  {
    const selected = { Proxy: "node-89" };
    const r = await runSingle({
      name: "18. 89%/90%/100% 残包边界与 HTML 劫持页拒绝",
      argument: "groups=Proxy&bytes=10000&minGain=10",
      groups: { Proxy: ["node-89", "node-html", "node-90", "node-100"] },
      selected,
      probePlan: (node) => ({
        "node-89": { delayMs: 10, size: 8999 },
        "node-html": { delayMs: 10, size: 20000, headers: { "Content-Type": "text/html; charset=utf-8" } },
        "node-90": { delayMs: 30, size: 9000 },
        "node-100": { delayMs: 80, size: 10000 },
      }[node]),
    });
    assert.strictEqual(selected.Proxy, "node-90");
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
