# loon-script

适用于 **Loon（macOS / iOS / iPadOS）** 的自动化脚本仓库。

## `loon_auto_select.js` — 自动吞吐与防丢包优选脚本

用于替代原生 `url-test`（`url-test` 仅测 0 字节 204 单次延迟，晚高峰容易误选低延迟高丢包节点）。

### 核心机制

1. **真实载荷测速**：串行通过各候选节点下载指定大小载荷（默认 256 KB），以完整下载耗时综合评估 **握手延迟 + 丢包重传 + 单流吞吐**；关闭自动重定向与不安全证书（`"auto-redirect": false`、`insecure: false`），拒绝 `text/html` 劫持页，且超时（严格要求 `ms <= timeout`）或实际载荷不足目标 **90%** 的残包直接淘汰。
2. **极端拥塞降级**：若全员均无法在超时内完成主载荷且剩余时间预算充足，自动降级为 32 KB 探测，确保切离完全断流的节点。
3. **滞回防抖与全局快照保护**：原节点仍健康时，仅当新最优节点耗时 `< 原节点 × ratio` 且至少快 `minGain` 毫秒时才切换；在发出第一条探测前统一记录全部目标组的初始选择，若已选 `DIRECT` / `REJECT` 或测速期间（含多组共享缓存期间）被用户手动改动则放弃覆盖。
4. **切网延迟防抖与同网冷却**：针对 `network-changed` 事件支持 `delay`（按策略组基于 `$persistentStore` 尽力实现跨实例尾沿防抖、活跃等待/运行租期让路与在途过期取消，不保证严格原子互斥）与 `cooldown`（仅在获取到可辨识 Wi-Fi SSID/BSSID、最终选中策略健康——保持健康原节点或成功切换至更优节点——并启用冷却时记录且严格绑定策略名；无法识别强网络身份时返回未知并在评估后清除旧冷却，避免真实切网被误跳过；网络特征经轻量非加密双 32 位摘要避免明文落盘，不提供抗低熵 SSID 字典猜测的密码学隐私保证）。
5. **运行时兼容性与超时兜底**：不强依赖 Loon 官方未保证支持的 `clearTimeout`，并内置整轮执行预算 `maxTime`（默认 `80000` ms）与顶层异常兜底，确保任何场景下均可靠调用 `$done()`。

### 配置方法

1. 在 Loon 中开启全局 **「脚本（是否使用脚本）」** 开关；
2. 将目标策略组设为 `select`（`$config.setSelectPolicy` 仅对 `select` 组生效）：

```ini
[Proxy Group]
Proxy = select, Node-1, Node-2, Node-3, Node-4
```

3. 在 `[Script]` 中引用脚本（以下以新版语法为例，Loon 3.5.1 Build 983+）：

```ini
[Script]
# 定时巡检（每 30 分钟，拉取 256 KB）
cron "*/30 * * * *" then script("https://raw.githubusercontent.com/<user>/<repo>/main/loon_auto_select.js", "groups=Proxy&bytes=262144&timeout=4500&ratio=0.7&minGain=300&debug=false") with tag="节点自动吞吐优选", timeout=90
# 切网重测（4 秒防抖 + 15 秒同网冷却）
network-changed then script("https://raw.githubusercontent.com/<user>/<repo>/main/loon_auto_select.js", "groups=Proxy&bytes=262144&timeout=4500&ratio=0.7&minGain=300&delay=4000&cooldown=15000&debug=false") with tag="切网重测节点", timeout=90
```

> **iPhone / 省流量推荐**：将 `cron` 改为 `"*/30 * * * *"`，`bytes=131072`（128 KB），`timeout=4000`。

### `argument` 参数说明

| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `groups` | `Proxy` | 逗号分隔的目标 `select` 策略组名（自动去重保序，如 `Proxy,CDN`），建议每组 ≤ 10 个节点 |
| `bytes` | `262144` | 主测速载荷字节数（128 KB=`131072`，256 KB=`262144`，512 KB=`524288`） |
| `fallbackBytes` | `32768` | 全员主测速超时时的降级载荷字节数 |
| `timeout` | `4500` | 单节点测速超时（毫秒）；双轮最坏总耗时上限约为 `delay + 2s + 2 × 节点数 × (timeout + 1.5s)`，外层脚本 `timeout`（秒）应大于 `maxTime`（例如 `maxTime=80000` 配 `timeout=90`） |
| `maxTime` | `80000` | 整轮脚本执行时间预算（毫秒，别名 `budget`，支持 `10000~300000`，`0` 表示不限）；临近预算上限自动停止新探测并安全收尾 |
| `ratio` | `0.7` | 防抖比例：最优节点耗时需小于当前节点 `ratio` 倍才切换 |
| `minGain` | `300` | 防抖最小绝对收益（毫秒） |
| `delay` | `0` | 启动前等待并做尾沿防抖的毫秒数（别名 `debounce`，`0~30000`；`network-changed` 建议设为 `4000`） |
| `cooldown` | `0` | 同网络指纹下的最小重测冷却间隔（毫秒，`0~3600000`；仅在识别出 SSID/BSSID 强网络身份且最终选中策略健康——保持健康原节点或切换成功——时写入并严格绑定策略名；未知网络评估后清除旧冷却，全员失败、切换失败或 `cooldown=0` 的 `cron` 不写入；`network-changed` 建议设为 `15000`） |
| `exclude` | 空 | 额外排除的节点名关键字（逗号分隔） |
| `notify` | `false` | 为 `true` 时仅在发生切换时发系统通知 |
| `debug` | `false` | 为 `true` 时在完成策略组评估后发调试通知（因防抖取消、让路或冷却跳过提前退出时仅记日志不弹窗） |
| `url` | Cloudflare `__down` | 自定义测速 URL 模板，支持 `{bytes}` 占位符 |

### 本地测试

```bash
node tests/test_loon_auto_select.js
```
