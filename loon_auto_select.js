// Loon 自动吞吐优选脚本 (替代 url-test)
//
// 原理：
//   1. 对目标 select 策略组中的候选节点逐一发起真实载荷下载（默认 256 KB），
//      以“完整下载耗时”同时度量 握手延迟 + 丢包重传 + 实际单流吞吐；
//      超时（严格校验 ms <= timeout）、重定向/HTML 劫持页或实际载荷不足目标 90% 的残包一律淘汰。
//   2. 若极端晚高峰全员无法在超时内完成主载荷，自动降级为 32 KB 探测，
//      确保至少切离彻底断流/卡死的节点。
//   3. 内置滞回防抖与全局起始快照保护：首条请求前记录全部目标组初始选择，
//      测速前后均校验当前选中策略，若为 DIRECT/REJECT 或测速期间被用户手动改动则不覆盖。
//   4. 支持通过 argument 同时托管多个 select 策略组，按组独立协调并共享本轮测速缓存。
//   5. 支持切网延迟防抖 (delay)、同网冷却节流 (cooldown) 与整轮截止时间预算 (maxTime)：
//      基于 $persistentStore 尽力实现跨实例尾沿防抖、活跃租期让路与在途过期取消，
//      不依赖 Loon 未保证的 clearTimeout；仅在存在可辨识网络身份（SSID/BSSID）时启用同网冷却。
//
// argument 可选参数（query string 格式，均可省略使用默认值）：
//   groups        : 逗号分隔的目标 select 策略组名，默认 "Proxy"（如 "Proxy,CDN"）
//   bytes         : 主测速载荷字节数，默认 262144 (256 KB)
//   fallbackBytes : 全员主测速超时时的降级载荷，默认 32768 (32 KB)
//   timeout       : 单节点测速超时(ms)，默认 4500
//   maxTime       : 整轮脚本执行预算(ms)，默认 80000（建议配合外层 timeout=90；0 表示不限）
//   ratio         : 防抖比例，新节点耗时 < 当前节点 * ratio 才切，默认 0.7
//   minGain       : 防抖最小绝对收益(ms)，默认 300
//   delay         : 启动前等待并做尾沿防抖的毫秒数，默认 0（别名 debounce，network-changed 建议 4000）
//   cooldown      : 同网络指纹下的最小重测间隔(ms)，默认 0（network-changed 建议 15000）
//   exclude       : 逗号分隔的排除名称关键字（默认排除 DIRECT/REJECT 及常见信息节点）
//   notify        : 是否在发生切换时弹出通知 ("true"/"false")，默认 "false"
//   debug         : 调试模式 ("true"/"false")，为 true 时完成策略组评估后弹窗汇报结果
//   url           : 自定义测速地址模板，支持 {bytes} 占位符，默认 Cloudflare __down

const BUILTIN_SKIP = new Set(["DIRECT", "REJECT", "REJECT-DROP", "NO-OP"]);
const DEFAULT_EXCLUDE_RE = /(更新|剩余|流量|到期|过期|套餐|官网|重置|邀请|群|频道|\.com)/i;
const STORE_PREFIX = "loon_auto_select:v2:";
const MIN_PAYLOAD_RATIO = 0.9;
const JS_GUARD_EXTRA_MS = 1500;
const BUDGET_RESERVE_MS = 2000;
const MAX_ACTIVE_LEASE_MS = 300000;

function safeDecode(str) {
  try {
    return decodeURIComponent(str);
  } catch (_) {
    return str;
  }
}

function parseStrictInt(v) {
  if (typeof v !== "string" || !/^\d+$/.test(v)) return NaN;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : NaN;
}

function parseStrictFloat(v) {
  if (typeof v !== "string" || !/^\d+(?:\.\d+)?$/.test(v)) return NaN;
  const f = Number(v);
  return Number.isFinite(f) ? f : NaN;
}

function parseArgument(raw) {
  const cfg = {
    groups: ["Proxy"],
    bytes: 262144,
    fallbackBytes: 32768,
    timeout: 4500,
    maxTime: 80000,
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
    const k = safeDecode(pair.slice(0, idx).trim());
    const v = safeDecode(pair.slice(idx + 1).trim());
    if (!v) continue;
    if (k === "groups") {
      const seen = new Set();
      const list = [];
      for (const item of v.split(",")) {
        const name = item.trim();
        if (name && !seen.has(name)) {
          seen.add(name);
          list.push(name);
        }
      }
      if (list.length) cfg.groups = list;
    } else if (k === "bytes") {
      const n = parseStrictInt(v);
      if (n >= 4096) cfg.bytes = n;
    } else if (k === "fallbackBytes") {
      const n = parseStrictInt(v);
      if (n >= 1024) cfg.fallbackBytes = n;
    } else if (k === "timeout") {
      const n = parseStrictInt(v);
      if (n >= 1000) cfg.timeout = n;
    } else if (k === "maxTime" || k === "budget") {
      const n = parseStrictInt(v);
      if (n === 0 || (n >= 10000 && n <= 300000)) cfg.maxTime = n;
    } else if (k === "ratio") {
      const f = parseStrictFloat(v);
      if (f > 0 && f <= 1) cfg.ratio = f;
    } else if (k === "minGain") {
      const n = parseStrictInt(v);
      if (n >= 0) cfg.minGain = n;
    } else if (k === "delay" || k === "debounce") {
      const n = parseStrictInt(v);
      if (n >= 0 && n <= 30000) cfg.delay = n;
    } else if (k === "cooldown") {
      const n = parseStrictInt(v);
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

function safeClearTimeout(timer) {
  if (timer === null || timer === undefined) return;
  try {
    if (typeof clearTimeout === "function") {
      clearTimeout(timer);
    }
  } catch (_) {}
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function hasPersistentStore() {
  return (
    typeof $persistentStore !== "undefined" &&
    $persistentStore &&
    typeof $persistentStore.read === "function" &&
    typeof $persistentStore.write === "function"
  );
}

function storeRead(key) {
  if (!hasPersistentStore()) return null;
  try {
    return $persistentStore.read(key);
  } catch (e) {
    console.log(`[auto-select] 读取持久化键失败 (${key}): ${e}`);
    return null;
  }
}

function storeWrite(value, key) {
  if (!hasPersistentStore()) return false;
  try {
    const ok = $persistentStore.write(value, key);
    if (ok !== true) {
      console.log(`[auto-select] 写入持久化键返回失败 (${key})`);
      return false;
    }
    return true;
  } catch (e) {
    console.log(`[auto-select] 写入持久化键异常 (${key}): ${e}`);
    return false;
  }
}

function storeDelete(key) {
  if (!hasPersistentStore()) return false;
  try {
    return $persistentStore.write(undefined, key) === true;
  } catch (e) {
    console.log(`[auto-select] 删除持久化键异常 (${key}): ${e}`);
    return false;
  }
}

function normalizeNetField(val) {
  if (typeof val !== "string") return "";
  const s = val.trim();
  if (!s) return "";
  const lower = s.toLowerCase();
  if (lower === "null" || lower === "nil" || lower === "undefined") return "";
  return s;
}

// 轻量双 32-bit FNV-1a 摘要：避免明文落盘（非密码学哈希，不防低熵字典猜测）
function hashSignature(input) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + ((i & 0xff) << 1);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

function getNetworkSignature() {
  let ssid = "";
  let bssid = "";
  let iface4 = "";
  let router4 = "";
  let iface6 = "";
  let router6 = "";
  let radio = "";

  // 1. 优先读取 Loon 官方文档与切网示例提供的 $config.getConfig()
  if (typeof $config !== "undefined" && $config && typeof $config.getConfig === "function") {
    try {
      const raw = $config.getConfig();
      if (raw) {
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (parsed && typeof parsed === "object") {
          ssid = normalizeNetField(parsed.ssid);
          bssid = normalizeNetField(parsed.bssid);
          iface4 = normalizeNetField(parsed.interface || parsed.primaryInterface);
        }
      }
    } catch (_) {}
  }

  // 2. 若运行时提供了兼容 $network 对象，则作为增强信息补充
  if (typeof $network !== "undefined" && $network && typeof $network === "object") {
    try {
      const wifi = $network.wifi && typeof $network.wifi === "object" ? $network.wifi : {};
      const v4 = $network.v4 && typeof $network.v4 === "object" ? $network.v4 : {};
      const v6 = $network.v6 && typeof $network.v6 === "object" ? $network.v6 : {};
      const cell =
        $network["cellular-data"] && typeof $network["cellular-data"] === "object"
          ? $network["cellular-data"]
          : {};
      if (!ssid) ssid = normalizeNetField(wifi.ssid);
      if (!bssid) bssid = normalizeNetField(wifi.bssid);
      if (!iface4) iface4 = normalizeNetField(v4.primaryInterface);
      router4 = normalizeNetField(v4.primaryRouter);
      iface6 = normalizeNetField(v6.primaryInterface);
      router6 = normalizeNetField(v6.primaryRouter);
      radio = normalizeNetField(cell.radio);
    } catch (_) {}
  }

  // 仅当存在可区分具体网络的 SSID 或 BSSID 时才构成强网络身份；
  // 单独的接口名（如 en0）、私网网关（如 192.168.1.1）或蜂窝制式在不同网络间高度重合，返回 null。
  if (!ssid && !bssid) {
    return null;
  }

  const rawSig = [ssid, bssid, iface4, router4, iface6, router6, radio].join("|");
  return hashSignature(rawSig);
}

function pendingKeyOf(group) {
  return `${STORE_PREFIX}pending:${group}`;
}

function cooldownKeyOf(group) {
  return `${STORE_PREFIX}last:${group}`;
}

function readPendingRecord(group) {
  const raw = storeRead(pendingKeyOf(group));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.token === "string") return parsed;
  } catch (_) {}
  return null;
}

function createRunCoordinator(groups, delayMs, actualDelayMs, deadline) {
  const token = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const registered = new Map();
  const supersededLocal = new Set();
  const activeGroups = [];
  const now = Date.now();
  const mode = delayMs > 0 ? "debounce" : "immediate";
  const initialState = actualDelayMs > 0 ? "waiting" : "running";
  const leaseUntil = deadline > 0 ? deadline : now + Math.max(90000, actualDelayMs + 60000);

  for (const group of groups) {
    // 零延迟任务（如 cron）若发现同组存在处于 waiting 或 running 租期内的切网任务，主动让路避免打断
    if (delayMs === 0 && hasPersistentStore()) {
      const prev = readPendingRecord(group);
      const prevActive =
        prev &&
        prev.mode === "debounce" &&
        (prev.state === "waiting" || prev.state === "running") &&
        typeof prev.leaseUntil === "number" &&
        prev.leaseUntil > now &&
        prev.leaseUntil - now <= MAX_ACTIVE_LEASE_MS;
      if (prevActive) {
        console.log(
          `[auto-select] [${group}] 检测到切网任务正处于 ${prev.state} 阶段，本轮定时任务跳过让路`
        );
        continue;
      }
    }

    const rec = {
      token,
      mode,
      state: initialState,
      waitUntil: actualDelayMs > 0 ? now + actualDelayMs : 0,
      leaseUntil,
      ts: now,
    };
    const ok = storeWrite(JSON.stringify(rec), pendingKeyOf(group));
    registered.set(group, ok);
    activeGroups.push(group);
  }

  function isSuperseded(group) {
    if (supersededLocal.has(group)) return true;
    // 只有本次确实登记成功，才允许根据后续标记取消当前任务，避免写入失败时被旧标记误杀
    if (!registered.get(group)) return false;
    const latest = readPendingRecord(group);
    if (latest && latest.token && latest.token !== token) {
      supersededLocal.add(group);
      return true;
    }
    return false;
  }

  function markState(group, state) {
    // 正向所有权确认：只有明确未过期且成功读取到自身 token 时才允许更新或释放租期，
    // 防止读取异常时误覆盖更新实例的记录。
    if (!registered.get(group) || supersededLocal.has(group)) return;
    const latest = readPendingRecord(group);
    if (!latest || latest.token !== token) {
      if (latest && latest.token && latest.token !== token) {
        supersededLocal.add(group);
      }
      return;
    }
    const rec = {
      token,
      mode,
      state,
      waitUntil: 0,
      leaseUntil: state === "finished" ? 0 : leaseUntil,
      ts: Date.now(),
    };
    storeWrite(JSON.stringify(rec), pendingKeyOf(group));
  }

  function releaseAll() {
    for (const group of activeGroups) {
      markState(group, "finished");
    }
  }

  return { token, activeGroups, registered, isSuperseded, markState, releaseAll };
}

function shouldSkipGroupByCooldown(cooldownMs, group, netSig, currentSelected) {
  if (cooldownMs <= 0 || !netSig || !hasPersistentStore()) return false;
  const raw = storeRead(cooldownKeyOf(group));
  if (!raw) return false;
  try {
    const prev = JSON.parse(raw);
    if (!prev || prev.ok !== true || typeof prev.ts !== "number" || !prev.net) return false;
    // 严格要求冷却记录与当前配置均具备有效策略名且一致，避免旧格式记录或空选择误命中冷却
    if (
      typeof prev.selected !== "string" ||
      !prev.selected ||
      typeof currentSelected !== "string" ||
      !currentSelected ||
      prev.selected !== currentSelected
    ) {
      return false;
    }
    const elapsed = Date.now() - prev.ts;
    if (elapsed >= 0 && elapsed < cooldownMs && prev.net === netSig) {
      console.log(
        `[auto-select] [${group}] 距上次同网络健康测速仅 ${elapsed}ms (< ${cooldownMs}ms)，跳过冗余测速`
      );
      return true;
    }
  } catch (e) {
    console.log(`[auto-select] [${group}] 解析冷却状态失败: ${e}`);
  }
  return false;
}

function recordGroupCooldown(group, netSig, finalSelected) {
  if (!netSig || !hasPersistentStore()) return false;
  return storeWrite(
    JSON.stringify({ ts: Date.now(), net: netSig, ok: true, selected: finalSelected || "" }),
    cooldownKeyOf(group)
  );
}

function clearGroupCooldown(group) {
  return storeDelete(cooldownKeyOf(group));
}

function hasNetworkChanged(startNetSig) {
  const liveNetSig = getNetworkSignature();
  if (!startNetSig && !liveNetSig) return false;
  return liveNetSig !== startNetSig;
}

function getSubPolicies(groupName, maxWaitMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (names) => {
      if (settled) return;
      settled = true;
      safeClearTimeout(timer);
      resolve(names);
    };

    const waitMs = Math.max(500, Math.min(2000, maxWaitMs || 2000));
    const timer = setTimeout(() => finish([]), waitMs);

    try {
      const fn =
        $config &&
        (typeof $config.getSubPolicies === "function"
          ? $config.getSubPolicies
          : typeof $config.getSubPolicys === "function"
            ? $config.getSubPolicys
            : null);
      if (!fn) return finish([]);

      fn.call($config, groupName, (raw) => {
        if (settled) return;
        if (!raw) return finish([]);
        try {
          const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
          if (!Array.isArray(parsed)) return finish([]);
          const names = parsed
            .map((item) => (typeof item === "string" ? item : item && item.name))
            .filter((s) => typeof s === "string" && s.trim().length > 0);
          finish(names);
        } catch (e) {
          console.log(`[auto-select] 解析 ${groupName} 子策略失败: ${e}`);
          finish([]);
        }
      });
    } catch (e) {
      console.log(`[auto-select] 调用 getSubPolicies(${groupName}) 异常: ${e}`);
      finish([]);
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

function getHeaderValue(resp, lowerName) {
  if (!resp || !resp.headers || typeof resp.headers !== "object") return "";
  for (const key of Object.keys(resp.headers)) {
    if (key.toLowerCase() === lowerName) {
      const val = resp.headers[key];
      return typeof val === "string" ? val : String(val || "");
    }
  }
  return "";
}

function probeNode(node, urlTemplate, bytes, timeout) {
  const url = urlTemplate.replace("{bytes}", String(bytes));
  const minAcceptedBytes = Math.ceil(bytes * MIN_PAYLOAD_RATIO);

  return new Promise((resolve) => {
    let settled = false;
    const t0 = Date.now();
    const finish = (result) => {
      if (settled) return;
      settled = true;
      safeClearTimeout(guard);
      resolve(result);
    };

    const guard = setTimeout(() => {
      finish({ node, ok: false, ms: Infinity, size: 0, kbps: 0, err: "js-guard-timeout" });
    }, timeout + JS_GUARD_EXTRA_MS);

    try {
      $httpClient.get(
        {
          url,
          node,
          timeout,
          "binary-mode": true,
          "auto-redirect": false,
          "auto-cookie": false,
          insecure: false,
          headers: {
            "Cache-Control": "no-cache",
          },
        },
        (err, resp, data) => {
          if (settled) return;
          try {
            const ms = Math.max(1, Date.now() - t0);
            const status = resp ? (resp.status || resp.statusCode || 0) : 0;
            const size = getDataByteLength(data);
            const contentType = getHeaderValue(resp, "content-type").toLowerCase();
            const isHtmlPage = contentType.startsWith("text/html");
            const withinTimeout = ms <= timeout;
            const ok =
              !err &&
              withinTimeout &&
              status >= 200 &&
              status < 300 &&
              !isHtmlPage &&
              size >= minAcceptedBytes;
            const kbps = ok ? Math.round((size / 1024) / (ms / 1000)) : 0;
            finish({
              node,
              ok,
              ms: ok ? ms : Infinity,
              size,
              kbps,
              err: err
                ? String(err)
                : ok
                  ? ""
                  : !withinTimeout
                    ? `exceeded-timeout(${ms}ms>${timeout}ms)`
                    : isHtmlPage
                      ? `unexpected-html(${contentType})`
                      : `status=${status},size=${size}`,
            });
          } catch (cbErr) {
            finish({ node, ok: false, ms: Infinity, size: 0, kbps: 0, err: String(cbErr) });
          }
        }
      );
    } catch (callErr) {
      finish({ node, ok: false, ms: Infinity, size: 0, kbps: 0, err: String(callErr) });
    }
  });
}

function getRemainingBudgetMs(deadline) {
  if (!deadline) return Infinity;
  return deadline - Date.now();
}

async function runGroup(group, cfg, cache, coordinator, deadline, initialCurrent, startNetSig) {
  if (coordinator.isSuperseded(group) || hasNetworkChanged(startNetSig)) {
    const msg = `[${group}] 已被更新的触发任务或新网络取代，停止执行`;
    console.log(`[auto-select] ${msg}`);
    return {
      measured: false,
      finalHealthy: false,
      finalSelected: initialCurrent,
      switched: false,
      superseded: true,
      summary: msg,
    };
  }

  if (initialCurrent && BUILTIN_SKIP.has(initialCurrent.toUpperCase())) {
    const msg = `[${group}] 当前为手动内置策略 (${initialCurrent})，跳过`;
    console.log(`[auto-select] ${msg}`);
    return {
      measured: false,
      finalHealthy: false,
      finalSelected: initialCurrent,
      switched: false,
      superseded: false,
      summary: msg,
    };
  }

  // 多组共享缓存场景下，在进入该组测速前先校验自任务启动后是否已被用户手动改选
  const currentBeforeRun = $config.getSelectedPolicy(group);
  if (currentBeforeRun && BUILTIN_SKIP.has(currentBeforeRun.toUpperCase())) {
    const msg = `[${group}] 任务期间已手动切至内置策略 (${currentBeforeRun})，跳过`;
    console.log(`[auto-select] ${msg}`);
    return {
      measured: false,
      finalHealthy: false,
      finalSelected: currentBeforeRun,
      switched: false,
      superseded: false,
      summary: msg,
    };
  }
  if (currentBeforeRun !== initialCurrent) {
    const msg = `[${group}] 任务期间当前选择已变更为 ${currentBeforeRun || "无"}（起始 ${initialCurrent || "无"}），跳过覆盖`;
    console.log(`[auto-select] ${msg}`);
    return {
      measured: false,
      finalHealthy: false,
      finalSelected: currentBeforeRun,
      switched: false,
      superseded: false,
      summary: msg,
    };
  }

  const remainingBeforeSub = getRemainingBudgetMs(deadline);
  if (remainingBeforeSub < BUDGET_RESERVE_MS) {
    const msg = `[${group}] 剩余执行预算不足 (${remainingBeforeSub}ms)，停止测速`;
    console.log(`[auto-select] ${msg}`);
    return {
      measured: false,
      finalHealthy: false,
      finalSelected: initialCurrent,
      switched: false,
      superseded: false,
      summary: msg,
    };
  }

  const rawSubs = await getSubPolicies(group, remainingBeforeSub - 500);
  const candidates = filterCandidates(rawSubs, cfg.exclude);
  if (candidates.length === 0) {
    const msg = `[${group}] 未获取到有效候选节点（确认策略组名为 select 且非空）`;
    console.log(`[auto-select] ${msg}`);
    return {
      measured: false,
      finalHealthy: false,
      finalSelected: initialCurrent,
      switched: false,
      superseded: false,
      summary: msg,
    };
  }

  // 若当前节点在候选列表中，优先探测当前节点，确保预算提前耗尽时也已知晓当前节点是否健康
  const orderedCandidates =
    initialCurrent && candidates.includes(initialCurrent)
      ? [initialCurrent, ...candidates.filter((n) => n !== initialCurrent)]
      : candidates;

  let measuredAny = false;
  let budgetExhausted = false;

  async function measureAll(bytes) {
    const results = [];
    for (const node of orderedCandidates) {
      if (coordinator.isSuperseded(group) || hasNetworkChanged(startNetSig)) {
        return { results, abortedBySupersede: true };
      }
      const key = `${bytes}:${node}`;
      if (!cache.has(key)) {
        const remaining = getRemainingBudgetMs(deadline);
        const maxReqTimeout = remaining - JS_GUARD_EXTRA_MS - 500;
        if (maxReqTimeout < 1000) {
          budgetExhausted = true;
          console.log(`[auto-select] [${group}] 剩余时间预算不足 (${remaining}ms)，提前结束后续探测`);
          break;
        }
        const effectiveTimeout = Math.min(cfg.timeout, maxReqTimeout);
        measuredAny = true;
        // 串行测速，避免多节点同时拉取互相抢占本地带宽造成失真
        cache.set(key, await probeNode(node, cfg.urlTemplate, bytes, effectiveTimeout));
      } else {
        measuredAny = true;
      }
      results.push(cache.get(key));
    }
    return { results, abortedBySupersede: false };
  }

  let usedBytes = cfg.bytes;
  let round = await measureAll(cfg.bytes);
  if (round.abortedBySupersede || coordinator.isSuperseded(group) || hasNetworkChanged(startNetSig)) {
    const msg = `[${group}] 测速期间收到更新触发或网络已变化，放弃本轮旧结果`;
    console.log(`[auto-select] ${msg}`);
    return {
      measured: measuredAny,
      finalHealthy: false,
      finalSelected: initialCurrent,
      switched: false,
      superseded: true,
      summary: msg,
    };
  }

  let results = round.results;
  let alive = results.filter((r) => r.ok).sort((a, b) => a.ms - b.ms);

  // 极端晚高峰兜底：主载荷全员超时时降级测小载荷，避免死锁在完全断流的节点
  if (alive.length === 0 && !budgetExhausted && cfg.fallbackBytes < cfg.bytes) {
    if (coordinator.isSuperseded(group) || hasNetworkChanged(startNetSig)) {
      const msg = `[${group}] 降级测速前检测到更新触发或网络已变化，放弃本轮旧结果`;
      console.log(`[auto-select] ${msg}`);
      return {
        measured: measuredAny,
        finalHealthy: false,
        finalSelected: initialCurrent,
        switched: false,
        superseded: true,
        summary: msg,
      };
    }
    const remainingBeforeFallback = getRemainingBudgetMs(deadline);
    if (remainingBeforeFallback >= JS_GUARD_EXTRA_MS + 1500) {
      console.log(
        `[auto-select] [${group}] 全员未在 ${cfg.timeout}ms 内完成 ${Math.round(cfg.bytes / 1024)}KB，降级测 ${Math.round(cfg.fallbackBytes / 1024)}KB`
      );
      usedBytes = cfg.fallbackBytes;
      round = await measureAll(cfg.fallbackBytes);
      if (round.abortedBySupersede || coordinator.isSuperseded(group) || hasNetworkChanged(startNetSig)) {
        const msg = `[${group}] 降级测速期间收到更新触发或网络已变化，放弃本轮旧结果`;
        console.log(`[auto-select] ${msg}`);
        return {
          measured: measuredAny,
          finalHealthy: false,
          finalSelected: initialCurrent,
          switched: false,
          superseded: true,
          summary: msg,
        };
      }
      results = round.results;
      alive = results.filter((r) => r.ok).sort((a, b) => a.ms - b.ms);
    } else {
      console.log(`[auto-select] [${group}] 剩余预算不足 (${remainingBeforeFallback}ms)，跳过降级测速`);
    }
  }

  const summary = results
    .map((r) => (r.ok ? `${r.node}:${r.ms}ms(${r.kbps}KB/s)` : `${r.node}:FAIL`))
    .join(" | ");
  console.log(`[auto-select] [${group}] (${Math.round(usedBytes / 1024)}KB) ${summary}`);

  if (alive.length === 0) {
    const msg = `[${group}] 全部失败，保持 ${initialCurrent}`;
    console.log(`[auto-select] ${msg}`);
    return {
      measured: measuredAny,
      finalHealthy: false,
      finalSelected: initialCurrent,
      switched: false,
      superseded: false,
      summary: `${msg}\n${summary}`,
    };
  }

  const best = alive[0];
  const curRes = results.find((r) => r.node === initialCurrent);
  const currentUntestedDueToBudget = !curRes && budgetExhausted && candidates.includes(initialCurrent);
  const currentDead = !currentUntestedDueToBudget && (!curRes || !curRes.ok);
  const significantlyFaster =
    best.node !== initialCurrent &&
    curRes &&
    curRes.ok &&
    best.ms < curRes.ms * cfg.ratio &&
    curRes.ms - best.ms >= cfg.minGain;

  if (currentDead || significantlyFaster) {
    if (coordinator.isSuperseded(group) || hasNetworkChanged(startNetSig)) {
      const msg = `[${group}] 切换前检测到更新触发或网络已变化，放弃写入旧选择`;
      console.log(`[auto-select] ${msg}`);
      return {
        measured: measuredAny,
        finalHealthy: false,
        finalSelected: initialCurrent,
        switched: false,
        superseded: true,
        summary: msg,
      };
    }

    // 切换前重读当前选择，避免覆盖测速期间用户手动切到 DIRECT/REJECT 或其他节点的操作
    const latestCurrent = $config.getSelectedPolicy(group);
    if (latestCurrent && BUILTIN_SKIP.has(latestCurrent.toUpperCase())) {
      const msg = `[${group}] 测速期间已手动切至内置策略 (${latestCurrent})，放弃覆盖`;
      console.log(`[auto-select] ${msg}`);
      return {
        measured: measuredAny,
        finalHealthy: false,
        finalSelected: latestCurrent,
        switched: false,
        superseded: false,
        summary: msg,
      };
    }
    if (latestCurrent !== initialCurrent) {
      const msg = `[${group}] 测速期间当前选择已变更为 ${latestCurrent || "无"}（原 ${initialCurrent || "无"}），放弃覆盖`;
      console.log(`[auto-select] ${msg}`);
      return {
        measured: measuredAny,
        finalHealthy: false,
        finalSelected: latestCurrent,
        switched: false,
        superseded: false,
        summary: msg,
      };
    }

    const ok = $config.setSelectPolicy(group, best.node) === true;
    const reason = currentDead ? "原节点超时/失效" : "吞吐显著更优";
    const msg = `${group}: ${initialCurrent || "无"} -> ${best.node} (${best.ms}ms, ~${best.kbps}KB/s, ${reason})`;
    console.log(`[auto-select] 切换${ok ? "成功" : "失败"} | ${msg}`);
    // 切换被拒时不得认定最终状态健康并写入冷却
    return {
      measured: measuredAny,
      finalHealthy: ok,
      finalSelected: ok ? best.node : initialCurrent,
      switched: ok,
      superseded: false,
      summary: msg,
    };
  }

  const keepMsg = curRes
    ? `${group}: 保持 ${initialCurrent} (${curRes.ms}ms, ~${curRes.kbps}KB/s), 最优 ${best.node} (${best.ms}ms)`
    : `${group}: 预算耗尽未完成当前节点测速，保守保持 ${initialCurrent}, 已测最优 ${best.node} (${best.ms}ms)`;
  console.log(`[auto-select] ${keepMsg}`);
  return {
    measured: measuredAny,
    finalHealthy: Boolean(curRes && curRes.ok),
    finalSelected: initialCurrent,
    switched: false,
    superseded: false,
    summary: keepMsg,
  };
}

(async () => {
  let doneCalled = false;
  function finishDone() {
    if (doneCalled) return;
    doneCalled = true;
    $done();
  }

  let coordinator = null;
  try {
    const startTime = Date.now();
    const cfg = parseArgument(typeof $argument === "string" ? $argument : "");
    const deadline = cfg.maxTime > 0 ? startTime + cfg.maxTime : 0;
    const remainingAtStart = getRemainingBudgetMs(deadline);
    const actualDelay =
      cfg.delay > 0 ? Math.min(cfg.delay, Math.max(0, remainingAtStart - BUDGET_RESERVE_MS)) : 0;

    coordinator = createRunCoordinator(cfg.groups, cfg.delay, actualDelay, deadline);
    if (coordinator.activeGroups.length === 0) {
      return;
    }

    if (actualDelay > 0) {
      await sleep(actualDelay);
    }

    const runnableGroups = coordinator.activeGroups.filter((group) => {
      if (coordinator.isSuperseded(group)) {
        console.log(`[auto-select] [${group}] 防抖等待 ${actualDelay}ms 期间收到更新触发，取消当前旧任务`);
        return false;
      }
      return true;
    });
    if (runnableGroups.length === 0) {
      return;
    }

    // 统一在第一条 HTTP 请求之前为所有目标组拍摄初始选择快照（修复多组共享缓存手动修改覆盖）
    const initialSelections = new Map();
    for (const group of runnableGroups) {
      initialSelections.set(group, $config.getSelectedPolicy(group));
    }

    const startNetSig = getNetworkSignature();
    const targetGroups = runnableGroups.filter(
      (group) =>
        !shouldSkipGroupByCooldown(
          cfg.cooldown,
          group,
          startNetSig,
          initialSelections.get(group)
        )
    );
    if (targetGroups.length === 0) {
      return;
    }

    for (const group of targetGroups) {
      coordinator.markState(group, "running");
    }

    const cache = new Map();
    const switched = [];
    const allSummaries = [];

    for (const group of targetGroups) {
      const res = await runGroup(
        group,
        cfg,
        cache,
        coordinator,
        deadline,
        initialSelections.get(group),
        startNetSig
      );
      if (res) {
        allSummaries.push(res.summary);
        if (res.switched) switched.push(res.summary);
        if (cfg.cooldown > 0 && res.measured && !res.superseded && !coordinator.isSuperseded(group)) {
          if (startNetSig && !hasNetworkChanged(startNetSig) && res.finalHealthy) {
            recordGroupCooldown(group, startNetSig, res.finalSelected);
          } else if (!startNetSig && !hasNetworkChanged(startNetSig)) {
            // 未知网络完成实际评估（且未在途中切入新网络）后清除旧网络冷却，避免短时切回原网复用过时冷却
            clearGroupCooldown(group);
          }
        }
      }
    }

    if (typeof $notification !== "undefined" && $notification && typeof $notification.post === "function") {
      if (cfg.debug && allSummaries.length > 0) {
        $notification.post(
          "Loon 节点自动优选 (调试)",
          `完成 ${targetGroups.join(",")}`,
          allSummaries.join("\n")
        );
      } else if (cfg.notify && switched.length > 0) {
        $notification.post("Loon 节点自动优选", `已切换 ${switched.length} 个策略组`, switched.join("\n"));
      }
    }
  } catch (e) {
    console.log(`[auto-select] 运行异常: ${e}`);
  } finally {
    if (coordinator) {
      try {
        coordinator.releaseAll();
      } catch (_) {}
    }
    finishDone();
  }
})();
