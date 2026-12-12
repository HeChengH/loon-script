// Loon 自动吞吐优选脚本 (替代 url-test)
//
// 原理：
//   1. 对目标 select 策略组中的候选节点逐一发起真实载荷下载（默认 256 KB），
//      以“完整下载耗时”同时度量 握手延迟 + 丢包重传 + 实际单流吞吐。
//   2. 若极端晚高峰全员无法在超时内完成 256 KB，自动降级为 32 KB 探测，
//      确保至少切离彻底断流/卡死的节点。
//   3. 内置滞回防抖：当前节点健康时，仅当最优节点快于当前节点达到阈值才切换，
//      防止出口 IP 频繁横跳；若手动选择了 DIRECT/REJECT 则跳过不覆盖。
//   4. 支持通过 argument 同时托管多个 select 策略组，且共享同一轮节点测速结果。
//   5. 支持切网延迟防抖 (delay) 与同网冷却节流 (cooldown)：基于 $persistentStore 实现
//      跨实例尾沿防抖，避免 network-changed 短时间连发或网络尚未就绪时误测误切。
//
// argument 可选参数（query string 格式，均可省略使用默认值）：
//   groups        : 逗号分隔的目标 select 策略组名，默认 "Proxy"（如 "Proxy,CDN"）
//   bytes         : 主测速载荷字节数，默认 262144 (256 KB)
//   fallbackBytes : 全员主测速超时时的降级载荷，默认 32768 (32 KB)
//   timeout       : 单节点测速超时(ms)，默认 4500
//   ratio         : 防抖比例，新节点耗时 < 当前节点 * ratio 才切，默认 0.7
//   minGain       : 防抖最小绝对收益(ms)，默认 300
//   delay         : 启动前等待并做尾沿防抖的毫秒数，默认 0（network-changed 建议 4000）
//   cooldown      : 同网络指纹下的最小重测间隔(ms)，默认 0（network-changed 建议 15000）
//   exclude       : 逗号分隔的排除名称关键字（默认排除 DIRECT/REJECT 及常见信息节点）
//   notify        : 是否在发生切换时弹出通知 ("true"/"false")，默认 "false"
//   debug         : 调试模式 ("true"/"false")，为 true 时无论是否切换都会弹窗汇报测速结果
//   url           : 自定义测速地址模板，支持 {bytes} 占位符，默认 Cloudflare __down

const BUILTIN_SKIP = new Set(["DIRECT", "REJECT", "REJECT-DROP", "NO-OP"]);
const DEFAULT_EXCLUDE_RE = /(更新|剩余|流量|到期|过期|套餐|官网|重置|邀请|群|频道|\.com)/i;
const STORE_PREFIX = "loon_auto_select:v1:";

function parseArgument(raw) {
  const cfg = {
    groups: ["Proxy"],
    bytes: 262144,
    fallbackBytes: 32768,
    timeout: 4500,
    ratio: 0.7,
    minGain: 300,
    delay: 0,
    cooldown: 0,
    exclude: [],
    notify: false,
    debug: false,
    urlTemplate: "https://speed.cloudflare.com/__down?bytes={bytes}",
  };
  if (typeof raw !== "string" || !raw.trim()) return cfg;

  for (const pair of raw.split("&")) {
    const idx = pair.indexOf("=");
    if (idx <= 0) continue;
    const k = decodeURIComponent(pair.slice(0, idx).trim());
    const v = decodeURIComponent(pair.slice(idx + 1).trim());
    if (!v) continue;
    if (k === "groups") {
      const list = v.split(",").map((s) => s.trim()).filter(Boolean);
      if (list.length) cfg.groups = list;
    } else if (k === "bytes") {
      const n = parseInt(v, 10);
      if (n >= 4096) cfg.bytes = n;
    } else if (k === "fallbackBytes") {
      const n = parseInt(v, 10);
      if (n >= 1024) cfg.fallbackBytes = n;
    } else if (k === "timeout") {
      const n = parseInt(v, 10);
      if (n >= 1000) cfg.timeout = n;
    } else if (k === "ratio") {
      const f = parseFloat(v);
      if (f > 0 && f <= 1) cfg.ratio = f;
    } else if (k === "minGain") {
      const n = parseInt(v, 10);
      if (n >= 0) cfg.minGain = n;
    } else if (k === "delay" || k === "debounce") {
      const n = parseInt(v, 10);
      if (n >= 0 && n <= 30000) cfg.delay = n;
    } else if (k === "cooldown") {
      const n = parseInt(v, 10);
      if (n >= 0 && n <= 3600000) cfg.cooldown = n;
    } else if (k === "exclude") {
      cfg.exclude = v.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (k === "notify") {
      cfg.notify = v.toLowerCase() === "true";
    } else if (k === "debug") {
      cfg.debug = v.toLowerCase() === "true";
    } else if (k === "url") {
      cfg.urlTemplate = v;
    }
  }
  return cfg;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasPersistentStore() {
  return (
    typeof $persistentStore !== "undefined" &&
    $persistentStore &&
    typeof $persistentStore.read === "function" &&
    typeof $persistentStore.write === "function"
  );
}

function getNetworkSignature() {
  if (typeof $network === "undefined" || !$network || typeof $network !== "object") {
    return "";
  }
  try {
    const wifi = $network.wifi || {};
    const v4 = $network.v4 || {};
    const cell = $network["cellular-data"] || {};
    return [
      wifi.ssid || "",
      wifi.bssid || "",
      v4.primaryInterface || "",
      v4.primaryRouter || "",
      cell.radio || "",
    ].join("|");
  } catch (_) {
    return "";
  }
}

async function waitWithDebounce(delayMs, groupKey) {
  if (delayMs <= 0) return true;
  const storeAvailable = hasPersistentStore();
  const pendingKey = `${STORE_PREFIX}pending:${groupKey}`;
  const token = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  if (storeAvailable) {
    try {
      $persistentStore.write(token, pendingKey);
    } catch (e) {
      console.log(`[auto-select] 写入防抖标记失败: ${e}`);
    }
  }
  await sleep(delayMs);
  if (storeAvailable) {
    try {
      const latest = $persistentStore.read(pendingKey);
      if (latest && latest !== token) {
        console.log(`[auto-select] 防抖等待 ${delayMs}ms 期间收到更新触发，取消当前旧任务`);
        return false;
      }
    } catch (e) {
      console.log(`[auto-select] 读取防抖标记失败: ${e}`);
    }
  }
  return true;
}

function shouldSkipByCooldown(cooldownMs, groupKey, netSig) {
  if (cooldownMs <= 0 || !hasPersistentStore()) return false;
  const lastKey = `${STORE_PREFIX}last:${groupKey}`;
  try {
    const raw = $persistentStore.read(lastKey);
    if (!raw) return false;
    const prev = JSON.parse(raw);
    if (!prev || typeof prev.ts !== "number") return false;
    const elapsed = Date.now() - prev.ts;
    if (elapsed >= 0 && elapsed < cooldownMs && (prev.net || "") === netSig) {
      console.log(
        `[auto-select] 距上次同网络测速仅 ${elapsed}ms (< ${cooldownMs}ms)，跳过冗余测速`
      );
      return true;
    }
  } catch (e) {
    console.log(`[auto-select] 解析冷却状态失败: ${e}`);
  }
  return false;
}

function recordLastRun(groupKey, netSig) {
  if (!hasPersistentStore()) return;
  const lastKey = `${STORE_PREFIX}last:${groupKey}`;
  try {
    $persistentStore.write(JSON.stringify({ ts: Date.now(), net: netSig }), lastKey);
  } catch (e) {
    console.log(`[auto-select] 写入冷却状态失败: ${e}`);
  }
}

function getSubPolicies(groupName) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve([]);
      }
    }, 2000);

    try {
      $config.getSubPolicies(groupName, (raw) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!raw) return resolve([]);
        try {
          const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
          if (!Array.isArray(parsed)) return resolve([]);
          const names = parsed
            .map((item) => (typeof item === "string" ? item : item && item.name))
            .filter((s) => typeof s === "string" && s.trim().length > 0);
          resolve(names);
        } catch (e) {
          console.log(`[auto-select] 解析 ${groupName} 子策略失败: ${e}`);
          resolve([]);
        }
      });
    } catch (e) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        console.log(`[auto-select] 调用 getSubPolicies(${groupName}) 异常: ${e}`);
        resolve([]);
      }
    }
  });
}

function filterCandidates(names, customExcludes) {
  return names.filter((n) => {
    if (BUILTIN_SKIP.has(n.toUpperCase())) return false;
    if (DEFAULT_EXCLUDE_RE.test(n)) return false;
    for (const kw of customExcludes) {
      if (n.includes(kw)) return false;
    }
    return true;
  });
}

function getDataByteLength(data) {
  if (!data) return 0;
  if (typeof data.byteLength === "number") return data.byteLength;
  if (typeof data.length === "number") return data.length;
  return 0;
}

function probeNode(node, urlTemplate, bytes, timeout) {
  const url = urlTemplate.replace("{bytes}", String(bytes));
  return new Promise((resolve) => {
    let settled = false;
    const t0 = Date.now();
    const guard = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ node, ok: false, ms: Infinity, size: 0, kbps: 0, err: "js-guard-timeout" });
      }
    }, timeout + 1500);

    $httpClient.get(
      {
        url,
        node,
        timeout,
        "binary-mode": true,
        headers: {
          "Cache-Control": "no-cache",
        },
      },
      (err, resp, data) => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        const ms = Math.max(1, Date.now() - t0);
        const status = resp ? (resp.status || resp.statusCode || 0) : 0;
        const size = getDataByteLength(data);
        const ok = !err && status >= 200 && status < 300 && size >= bytes * 0.9;
        const kbps = ok ? Math.round((size / 1024) / (ms / 1000)) : 0;
        resolve({
          node,
          ok,
          ms: ok ? ms : Infinity,
          size,
          kbps,
          err: err ? String(err) : (ok ? "" : `status=${status},size=${size}`),
        });
      }
    );
  });
}

async function runGroup(group, cfg, cache) {
  const rawSubs = await getSubPolicies(group);
  const candidates = filterCandidates(rawSubs, cfg.exclude);
  if (candidates.length === 0) {
    const msg = `[${group}] 未获取到有效候选节点（确认策略组名为 select 且非空）`;
    console.log(`[auto-select] ${msg}`);
    return { switched: false, summary: msg };
  }

  const current = $config.getSelectedPolicy(group);
  if (current && BUILTIN_SKIP.has(current.toUpperCase())) {
    const msg = `[${group}] 当前为手动内置策略 (${current})，跳过`;
    console.log(`[auto-select] ${msg}`);
    return { switched: false, summary: msg };
  }

  async function measureAll(bytes) {
    const results = [];
    for (const node of candidates) {
      const key = `${bytes}:${node}`;
      if (!cache.has(key)) {
        // 串行测速，避免多节点同时拉取互相抢占本地带宽造成失真
        cache.set(key, await probeNode(node, cfg.urlTemplate, bytes, cfg.timeout));
      }
      results.push(cache.get(key));
    }
    return results;
  }

  let usedBytes = cfg.bytes;
  let results = await measureAll(cfg.bytes);
  let alive = results.filter((r) => r.ok).sort((a, b) => a.ms - b.ms);

  // 极端晚高峰兜底：主载荷全员超时时降级测小载荷，避免死锁在完全断流的节点
  if (alive.length === 0 && cfg.fallbackBytes < cfg.bytes) {
    console.log(
      `[auto-select] [${group}] 全员未在 ${cfg.timeout}ms 内完成 ${Math.round(cfg.bytes / 1024)}KB，降级测 ${Math.round(cfg.fallbackBytes / 1024)}KB`
    );
    usedBytes = cfg.fallbackBytes;
    results = await measureAll(cfg.fallbackBytes);
    alive = results.filter((r) => r.ok).sort((a, b) => a.ms - b.ms);
  }

  const summary = results
    .map((r) => (r.ok ? `${r.node}:${r.ms}ms(${r.kbps}KB/s)` : `${r.node}:FAIL`))
    .join(" | ");
  console.log(`[auto-select] [${group}] (${Math.round(usedBytes / 1024)}KB) ${summary}`);

  if (alive.length === 0) {
    const msg = `[${group}] 全部失败，保持 ${current}`;
    console.log(`[auto-select] ${msg}`);
    return { switched: false, summary: `${msg}\n${summary}` };
  }

  const best = alive[0];
  const curRes = results.find((r) => r.node === current);
  const currentDead = !curRes || !curRes.ok;
  const significantlyFaster =
    best.node !== current &&
    curRes &&
    curRes.ok &&
    best.ms < curRes.ms * cfg.ratio &&
    curRes.ms - best.ms >= cfg.minGain;

  if (currentDead || significantlyFaster) {
    const ok = $config.setSelectPolicy(group, best.node);
    const reason = currentDead ? "原节点超时/失效" : "吞吐显著更优";
    const msg = `${group}: ${current || "无"} -> ${best.node} (${best.ms}ms, ~${best.kbps}KB/s, ${reason})`;
    console.log(`[auto-select] 切换${ok ? "成功" : "失败"} | ${msg}`);
    return { switched: ok, summary: msg };
  }

  const keepMsg = `${group}: 保持 ${current} (${curRes.ms}ms, ~${curRes.kbps}KB/s), 最优 ${best.node} (${best.ms}ms)`;
  console.log(`[auto-select] ${keepMsg}`);
  return { switched: false, summary: keepMsg };
}

(async () => {
  const cfg = parseArgument(typeof $argument === "string" ? $argument : "");
  const groupKey = cfg.groups.slice().sort().join(",");

  const shouldContinue = await waitWithDebounce(cfg.delay, groupKey);
  if (!shouldContinue) {
    $done();
    return;
  }

  const netSig = getNetworkSignature();
  if (shouldSkipByCooldown(cfg.cooldown, groupKey, netSig)) {
    $done();
    return;
  }

  const cache = new Map();
  const switched = [];
  const allSummaries = [];

  for (const group of cfg.groups) {
    const res = await runGroup(group, cfg, cache);
    if (res) {
      allSummaries.push(res.summary);
      if (res.switched) switched.push(res.summary);
    }
  }

  if (cache.size > 0) {
    recordLastRun(groupKey, netSig);
  }

  if (typeof $notification !== "undefined") {
    if (cfg.debug) {
      $notification.post("Loon 节点自动优选 (调试)", `完成 ${cfg.groups.join(",")}`, allSummaries.join("\n"));
    } else if (cfg.notify && switched.length > 0) {
      $notification.post("Loon 节点自动优选", `已切换 ${switched.length} 个策略组`, switched.join("\n"));
    }
  }
  $done();
})();
