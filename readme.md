# Checkin

GLaDOS [签到控制台][checkin] 的自动签到方案：**GitHub 负责调度，本机 Mac 用真实 Chrome 执行**。

([GLaDOS][glados] 可用邀请码: `MW4DK-O0RSF-C7AOU-EN1MP`, 双方都有奖励天数)

> **重要（2026-12-07 修订）**：GitHub Actions **重新负责签到**，但执行者不是云端虚拟机，
> 而是挂在本仓库上的 **self-hosted runner（你自己的 Mac）**。云端虚拟机永远签不了，原因见下。

## 它怎么工作

| 环节 | 在哪里跑 | 做什么 |
| --- | --- | --- |
| **调度** | GitHub Actions | 每天北京时间 **08:20 / 09:20 / 10:20 / 11:20 / 12:20 / 13:20** 共 6 个班次，排队、记录、失败告警 |
| **真签到** | 本仓库 self-hosted runner（你的 Mac） | 启动真实 Chrome → 渲染 Cloudflare Turnstile → 点 Checkin → 读接口返回 |
| **兜底巡检推送** | GitHub 托管 runner | 每天北京时间 **22:23**（UTC 14:23）核对积分流水，**每次都推一条明确结果**：✅ 已签到 / ⚠️ 未签到或异常 / ❌ Cookie 失效；你每天只看 PushPlus 有没有推成功即可 |
| **手动诊断** | GitHub 托管 runner | 可选，看云端 API 签到返回的真实 `code:5` |

### 为什么一天排 6 个班次

这台 Mac 是笔记本，**08:20 它基本还在睡眠**——`pmset -g log` 实测每天第一次真实唤醒（HID 活动）分别在 12-01 11:54、12-02 08:09、12-04 08:11、12-06 09:40、12-07 09:27、12-08 09:15。机器睡着时 self-hosted runner 是离线的，那一刻下来的 job 没有 runner 可接。

所以排 6 个错开的点，**哪个点机器醒着就哪个点签到成功**。脚本是幂等的：已签到会走「读 `/api/user/points` 流水 → 今天已有 `system:checkin` → 立刻退出」，全程几秒，不会重复签、不会多开 Chrome、不会多调一次签到接口。

### 为什么不再按 cron 字符串区分班次

2026-12-08 实测：GitHub 免费版 `schedule` 漂移极大——当天 08:17 的班次**根本没有触发**，而 22:23 的班次被延迟了 **13 小时**，到北京时间 11:39 才 fire。旧 workflow 用 `github.event.schedule == '17 0 * * *'` 精确匹配 cron 字符串来区分「签到班次 / 巡检班次」，于是那次 11:39 的 schedule 只跑了 monitor，签到 job 因为 cron 对不上被**整条 skip**（run 47980475299 就是这么回事）。

现在的写法：`checkin.yml` 里**只要是 `schedule` 事件就尝试签到**，不看 cron 字符串；巡检同理。签到与巡检也拆成了两个独立 workflow，互不牵连。

### 为什么必须是 self-hosted runner

GLaDOS 自 2026-11 起，签到流程第 3 步要求 **Cloudflare Turnstile token**：

1. `GET /api/user/checkin/challenge` → `{ nonce, ttl, turnstile: sitekey }`
2. `proof = SHA-256(nonce + '.glados-observe-v1')` 的 hex
3. **浏览器渲染 Cloudflare Turnstile 组件拿到 token**
4. `POST /api/user/checkin  { nonce, proof, tsState, turnstile }`

第 3 步的 token 是 Cloudflare 用私钥签发的「这台浏览器真的跑过 JS」的证明，**在服务端算不出来，也没法伪造**。GitHub 托管 runner 是数据中心 IP，CF 的 pat 端点直接 401、Turnstile 组件不渲染、token 恒为 0 → 接口返回 `code:5`。

2026-11-14 三轮实测（有界面 Chrome + xvfb、强制 IPv4、`webdriver=false`）与 11-19 复核结论一致：sitekey `0x4AAAAAAFF5pkT0bg7fX7nw` 未变、challenge 正常下发 nonce/ttl=300s、proof 服务端仍然接受，**唯一缺的就是 turnstile token**。这是 CF 对机房 IP 的策略，改代码修不了。

换到自己的 Mac（家宽 IP + 真实 Chrome）后，token 正常生成，签到就是正常通过验证，不是绕过。

### 为什么用 self-hosted runner 而不是本机 launchd

- **睡过的班次不会丢**：GitHub 负责排队，Mac 睡眠错过某个班次后醒来会领到排队中的任务补跑；launchd 的时间点过了就是过了。配合一天 6 个错开的时间点，覆盖你实际起床的时间窗。
- **调度与执行分离**：时间表、历史、失败通知都在 GitHub 上看得到，不用翻本机日志。
- **单点权威**：签到成功与否有 GitHub Actions 的绿/红记录，不依赖本机 `state.json`。

## 使用说明

### 一、在 Mac 上装 self-hosted runner（一次性）

```bash
mkdir -p ~/actions-runner && cd ~/actions-runner
# 下载（本机直连 GitHub release 会 SSL 失败，走本机代理）
curl -x http://127.0.0.1:7890 -fL -o runner.tar.gz \
  https://github.com/actions/runner/releases/download/v2.338.2/actions-runner-osx-arm64-2.338.2.tar.gz
# 校验（Apple Silicon 版）
shasum -a 256 runner.tar.gz
# 期望 25a065af409ffa317ab4d5a3b614dd15fc9c40f2172bc1b35a1b1258e919a388
tar xzf runner.tar.gz

# 注册（token 在仓库 Settings → Actions → Runners → New self-hosted runner 取）
./config.sh --url https://github.com/wuleiyuan/checkin \
  --token <REGISTRATION_TOKEN> \
  --name mac-glados --labels glados,macos,arm64 \
  --work _work --unattended --replace

# 装成开机自启的 launchd 服务
./svc.sh install
./svc.sh start
```

> `svc.sh` 必须在**普通终端**里跑，不要放在沙箱/受限 shell 里——受限环境下 `launchctl bootstrap` 会返回
> `Bootstrap failed: 5: Input/output error`。

装完后建议给 plist 补一个 `KeepAlive`（`svc.sh` 默认只写 `RunAtLoad`）。没有它时，runner 进程一旦异常退出（例如日志里出现过的 `Runner connect error: The SSL connection could not be established`）launchd 不会拉起，runner 会一直离线：

```bash
# 编辑 ~/Library/LaunchAgents/actions.runner.wuleiyuan-checkin.mac-glados.plist，在 RunAtLoad 后加：
#   <key>KeepAlive</key>
#   <dict><key>SuccessfulExit</key><false/></dict>
launchctl bootout   gui/501/actions.runner.wuleiyuan-checkin.mac-glados
launchctl bootstrap gui/501 ~/Library/LaunchAgents/actions.runner.wuleiyuan-checkin.mac-glados.plist
```

确认在线：

```bash
gh api repos/wuleiyuan/checkin/actions/runners --jq '.runners[]|{name,status,labels:[.labels[].name]}'
# {"busy":false,"labels":["self-hosted","macOS","ARM64","glados"],"name":"mac-glados","status":"online"}
```

### 二、配置 Cookie 与通知（本仓库 Settings）

1. 登录 [GLaDOS][glados]，DevTools → Application → Cookies，复制**全部四枚**：`koa:sess`、`koa:sess.sig`、`gld:sess`、`gld:sess.sig`。缺 `gld:sess` 会直接判 Cookie 不完整。
2. **Settings → Secrets and variables → Actions → Secrets** 新建 `GLADOS`，值为四枚 Cookie 拼成的 `k=v; k=v; ...` 字符串。
   > 必须是 **Secret**，不能是 Variable：Variable 是明文存储、有读权限的人都能看到。
3. 需要推送提醒就加 Secret `NOTIFY`（[PushPlus][pushplus] 的 token）。
4. 可选 Variable：
   - `GLADOS_USER_AGENT`：与 Cookie 同源浏览器的完整 UA（默认用脚本内置的 Chrome/157 macOS UA）。
   - `CHECKIN_PROBE=1`：链路自检模式，只检查登录态 / Turnstile / 按钮，不点签到。

### 三、日常

- 什么都不用做。北京时间 08:20–13:20 共 6 个班次自动签到（醒着的那班成功，其余秒退），22:23 自动巡检推送。
- 想手动跑一次：
  - 签到：Actions → **checkin** → Run workflow，`mode` 选 `browser`（立即签）/ `probe`（只自检链路，不点签到）
  - 巡检与诊断：Actions → **run** → Run workflow，`mode` 选 `monitor`（只巡检）/ `api`（云端 API 诊断，故意暴露真实 `code:5`）

## 结果判定

GLaDOS 在 Cookie 失效/未授权时**依然返回 HTTP 200**，响应体为 `{"code":-2,"message":"没有权限"}`。因此绝不能靠 HTTP 状态码判断成败，只能看响应体里的 `code`：

| code | 含义 | 行为 | Actions |
| --- | --- | --- | --- |
| `0` | 签到成功 | 记录成功 | 绿色 |
| `1` | 今日已签到（重复执行） | 不重复加分，正常退出 | 绿色 |
| `4` | 设备校验不通过 | 提示删 Chrome profile 重试 / 更新 UA | **红色** |
| `5` | Cloudflare Turnstile 未过 | 提示检查网络、IP 是否被 CF 标记 | **红色** |
| `-2` | Cookie 失效/未授权 | 提示重新抓四枚 Cookie 更新 `GLADOS` | **红色** |
| 其他 | 未知错误 | 打印原始返回 | **红色** |

签到失败时进程退出码为 1，Actions 变红。不会出现「提示成功但其实没签到」的假绿灯。

**`code:1` 不是本程序签到成功**：说明今天已经签过了，但可能是别的端或人工签的。每条日志都会明确写出这一点，不谎称自动成功。

### 巡检（`monitor.js`）的口径

只看积分流水 `GET /api/user/points` 的 `history[]` 里 `detail == 目标日(Asia/Shanghai)` 且 `business == system:checkin` 的记录：

- 已签 → 推 ✅ 签到成功（含积分 / 余额 / 连续天数）
- 未签 → 推 ⚠️ 未签到；Cookie 失效 → 推 ❌
- 接口不可用 → 推 ⚠️ 未能确认（不冒充成功；某天没收到推送本身也是异常信号）

按北京时间判断星期：**00:00–08:59 运行时核对昨日**，**09:00 及以后核对当日**——GitHub schedule 常延迟数小时（实测 2026-11-15 从 UTC 14:23 延迟到 19:50），不这样处理会在凌晨误报漏签。

流水只能证明「账号没漏签」，不能证明「自动签到程序成功」——人工补签留的记录完全一样。

## 实现要点

### 为什么 spawn 普通 Chrome 而不是 `playwright.launch()`

实测 `playwright.launch()` 带的自动化标记会让 GLaDOS 判定为 Bot，直接返回 `code:4` 设备校验失败。脚本的做法是：

1. `spawn` 一个普通 Chrome 进程，带 `--remote-debugging-port=9333 --disable-blink-features=AutomationControlled`
2. `chromium.connectOverCDP('http://127.0.0.1:9333')` 接管

这才是干净的浏览器指纹。

### Chrome profile 放在工作区外

路径是 `~/.glados-checkin/chrome-profile`（`CHECKIN_PROFILE` 可覆盖），不是仓库目录里。因为 self-hosted runner 每次 checkout 会 `git clean` 工作区，profile 放里面会每次重建全新身份，容易触发设备校验。

### 代理变量必须清掉

CDP 走 `127.0.0.1:9333`，如果有 `HTTP_PROXY` 之类的环境变量，回环请求会被代理劫持。脚本启动时清空所有代理变量并把 `NO_PROXY` 设为 `127.0.0.1,localhost`。

### self-hosted job 不用 `actions/setup-node`

本机 runner 自带 Node 22，而 `setup-node` 要从 nodejs.org 下载（这台机器直连会挂住，日志表现为卡在 setup-node 步骤数分钟）。workflow 里直接用 runner 环境里的 `node` / `npm`。

## 相关文件

| 文件 | 作用 |
| --- | --- |
| `checkin-browser.js` | 本机真实 Chrome 签到（self-hosted runner 执行） |
| `main.js` | 纯 API 签到，仅用于云端诊断（`code:5` 复现） |
| `monitor.js` | 云端积分流水巡检 |
| `.github/workflows/checkin.yml` | 签到：self-hosted runner + 真实 Chrome，一天 6 个 schedule 点，schedule 事件一律尝试 |
| `.github/workflows/run.yml` | 巡检与诊断：`monitor`（22:23 推送）/ `api-diagnostic`（手动看 code:5） |

[glados]: https://github.com/glados-network/GLaDOS
[checkin]: https://glados.rocks/console/checkin
[pushplus]: https://www.pushplus.plus/
