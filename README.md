# loon-script

适用于 **Loon（macOS / iOS / iPadOS）** 的自动化脚本仓库。

## `loon_auto_select.js` — 自动吞吐与防丢包优选脚本

用于替代原生 `url-test`（`url-test` 仅测 0 字节 204 单次延迟，晚高峰容易误选低延迟高丢包节点）。

### 核心机制

1. **真实载荷测速**：串行通过各候选节点下载指定大小载荷（默认 256 KB），以完整下载耗时综合评估 **握手延迟 + 丢包重传 + 单流吞吐**，超时或残包直接淘汰。
2. **极端拥塞降级**：若全员均无法在超时内完成主载荷，自动降级为 32 KB 探测，确保切离完全断流的节点。
3. **滞回防抖与保护**：原节点仍健康时，仅当新最优节点耗时 `< 原节点 × ratio` 且至少快 `minGain` 毫秒时才切换；若手动选了 `DIRECT` / `REJECT` 则跳过不覆盖。
4. **切网延迟防抖与同网冷却**：针对 `network-changed` 事件支持 `delay`（跨实例尾沿防抖，等待网络就绪且连发抖动只执行最后一次）与 `cooldown`（同网络指纹冷却期内跳过冗余重测，真实切换网络后立即允许重测）。
5. **跨端兼容**：兼容 Loon for macOS 与 Loon for iOS。

### 配置方法

1. 在 Loon 中开启全局 **「脚本（是否使用脚本）」** 开关；
2. 将目标策略组设为 `select`（`$config.setSelectPolicy` 仅对 `select` 组生效）：

```ini
[Proxy Group]
Proxy = select, Node-1, Node-2, Node-3, Node-4
```

3. 在 `[Script]` 中引用脚本：

```ini
[Script]
# 均衡默认版（每 15 分钟，拉取 256 KB）
cron "*/15 * * * *" script-path=https://raw.githubusercontent.com/<user>/<repo>/main/loon_auto_select.js, timeout=60, tag=节点自动吞吐优选, enable=true, argument="groups=Proxy&bytes=262144&timeout=4500&ratio=0.7&minGain=300&debug=false"
network-changed script-path=https://raw.githubusercontent.com/<user>/<repo>/main/loon_auto_select.js, timeout=60, tag=切网重测节点, enable=true, argument="groups=Proxy&bytes=262144&timeout=4500&ratio=0.7&minGain=300&delay=4000&cooldown=15000&debug=false"
```

> **iPhone / 省流量推荐**：将 `cron` 改为 `"*/30 * * * *"`，`bytes=131072`（128 KB），`timeout=4000`。

### `argument` 参数说明

| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `groups` | `Proxy` | 逗号分隔的目标 `select` 策略组名（如 `Proxy,CDN`），建议每组 ≤ 10 个节点 |
| `bytes` | `262144` | 主测速载荷字节数（128 KB=`131072`，256 KB=`262144`，512 KB=`524288`） |
| `fallbackBytes` | `32768` | 全员主测速超时时的降级载荷字节数 |
| `timeout` | `4500` | 单节点测速超时（毫秒）；外层脚本 `timeout`（秒）需大于 `节点数 × 单节点超时 + 10s` |
| `ratio` | `0.7` | 防抖比例：最优节点耗时需小于当前节点 `ratio` 倍才切换 |
| `minGain` | `300` | 防抖最小绝对收益（毫秒） |
| `delay` | `0` | 启动前等待并做尾沿防抖的毫秒数（别名 `debounce`，`0~30000`；`network-changed` 建议设为 `4000`） |
| `cooldown` | `0` | 同网络指纹下的最小重测冷却间隔（毫秒，`0~3600000`；`network-changed` 建议设为 `15000`） |
| `exclude` | 空 | 额外排除的节点名关键字（逗号分隔） |
| `notify` | `false` | 为 `true` 时仅在发生切换时发系统通知 |
| `debug` | `false` | 为 `true` 时每次运行结束均发调试通知 |
| `url` | Cloudflare `__down` | 自定义测速 URL 模板，支持 `{bytes}` 占位符 |

### 本地测试

```bash
node tests/test_loon_auto_select.js
```
