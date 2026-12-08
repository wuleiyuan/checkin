# Checkin

GLaDOS [签到控制台][checkin] 的自动签到方案：**本机 Mac 负责触发，GitHub Actions 用真实 Chrome 执行**。

([GLaDOS][glados] 可用邀请码: `MW4DK-O0RSF-C7AOU-EN1MP`, 双方都有奖励天数)

> **重要（2026-12-08 修订）**：签到**执行**在 GitHub Actions 的 **self-hosted runner（你自己的 Mac）**
> 上用真实 Chrome 完成，日志与红绿状态都留在 GitHub；但**触发**由本机 launchd 发起。
> 原因是 GitHub 免费版的 `schedule` 并不按 cron 逐条执行（实测见下），把它当唯一触发器会漏签。

## 它怎么工作

| 环节 | 在哪里跑 | 做什么 |
| --- | --- | --- |
| **触发** | 本机 launchd（`com.wuleiyuan.glados-trigger`） | 每天北京时间 **08:30 / 10:30 / 13:30 / 21:30** 调 `gh workflow run`；launchd 有「错过则唤醒后补跑」语义 |
| **真签到** | 本仓库 self-hosted runner（你的 Mac） | 启动真实 Chrome → 渲染 Cloudflare Turnstile → 点 Checkin → 读接口返回 |
| **兜底巡检推送** | GitHub 托管 runner | 每天北京时间 **22:23**（UTC 14:23）核对积分流水，**每次都推一条明确结果**：✅ 已签到 / ⚠️ 未签到或异常 / ❌ Cookie 失效；你每天只看 PushPlus 有没有推成功即可 |
| **手动诊断** | GitHub 托管 runner | 可选，看云端 API 签到返回的真实 `code:5` |

### 为什么不由 GitHub `schedule` 直接触发（2026-12-08 实测）

原来的设计是「GitHub 排 6 个 cron 点，哪个点机器醒着就哪个点签」。实测证明这条路不通：

**GitHub 免费版每天最多 fire 一次 `schedule`，且时刻大幅漂移。** 统计 11-22 ~ 12-08 的 `event=schedule` 记录，几乎每天只有 **1 条**（11-24 是唯一例外，2 条）；触发时刻换算北京时间分别是 11-39 / 05:57 / 05:56 / 06:03 / 00:41 / 20:32 / 12:47 / 05:50 / 05:47 / 06:46 / 07:05 / 07:09——**大多落在清晨 5–7 点**，正是这台 Mac 睡眠的时段。

2026-12-08 的验证最直接：当天排了 08:20 / 09:20 / 10:20 / 11:20 / 12:20 / 13:20 六个 cron，实测 **12:20 与 13:20 均未触发**，全天只有 03:39 UTC 一条，还是旧的 22:23 cron 延迟 13 小时来的（run 47980475299），并且因为当时 workflow 用 cron 字符串区分班次，签到 job 被整条 skip。

**结论：cron 数量加多少都没用，GitHub 侧不能作为可靠触发器。**

### 本机触发的做法

launchd 的 `StartCalendarInterval` 具备「错过则在唤醒后补跑」语义，正好补上 GitHub 缺的那一环：

```
本机 launchd（08:30 / 10:30 / 13:30 / 21:30）
  → ~/.glados-checkin/trigger-checkin.sh
    → gh workflow run checkin.yml -f mode=browser
      → GitHub self-hosted runner 领任务
        → checkin-browser.js 用真实 Chrome 签到
```

脚本做的事：等网络就绪（最多 10×5 秒）→ 检查是否已有排队/运行中的 checkin run（有就跳过，不叠加）→ 触发 → 记日志到 `~/.glados-checkin/trigger.log`。文件锁防重入。

**幂等性**：`checkin-browser.js` 自带「今日已签则 8 秒退出」的判断（读 `/api/user/points` 流水 → 今天已有 `system:checkin` → 直接跳过）。所以四个班次重复触发只会多几条「⏭️ 今日已签到」，不会重复签到、不会多开 Chrome。

### 为什么保留 `schedule` 也照跑

`checkin.yml` 里仍留着 `schedule`，且**只要是 `schedule` 事件就尝试签到**，不看 cron 字符串。这样 GitHub 万一真的 fire 了（哪怕漂到任意时刻），只要 Mac 醒着就多一次机会；配合本机触发，两边互补。

### 为什么必须是 self-hosted runner

GLaDOS 自 2026-11 起，签到流程第 3 步要求 **Cloudflare Turnstile token**：

1. `GET /api/user/checkin/challenge` → `{ nonce, ttl, turnstile: sitekey }`
2. `proof = SHA-256(nonce + '.glados-observe-v1')` 的 hex
3. **浏览器渲染 Cloudflare Turnstile 组件拿到 token**
4. `POST /api/user/checkin  { nonce, proof, tsState, turnstile }`

第 3 步的 token 是 Cloudflare 用私钥签发的「这台浏览器真的跑过 JS」的证明，**在服务端算不出来，也没法伪造**。GitHub 托管 runner 是数据中心 IP，CF 的 pat 端点直接 401、Turnstile 组件不渲染、token 恒为 0 → 接口返回 `code:5`。

2026-11-14 三轮实测（有界面 Chrome + xvfb、强制 IPv4、`webdriver=false`）与 11-19 复核结论一致：sitekey `0x4AAAAAAFF5pkT0bg7fX7nw` 未变、challenge 正常下发 nonce/ttl=300s、proof 服务端仍然接受，**唯一缺的就是 turnstile token**。这是 CF 对机房 IP 的策略，改代码修不了。

换到自己的 Mac（家宽 IP + 真实 Chrome）后，token 正常生成，签到就是正常通过验证，不是绕过。

### 为什么用 self-hosted runner 而不是纯本机 launchd

早晚都是本机在跑，但**执行放在 GitHub Actions 里**有几个实在的好处：

- **单点权威**：签到成功与否有 GitHub Actions 的绿/红记录和历史，不用翻本机 `state.json`。
- **推送与告警统一**：失败会走 GitHub 的失败通知，巡检 job 也读同一套 Secret。
- **环境干净**：runner 每次 checkout 出新工作区，不会有本机残留的 node_modules / cookie.txt 干扰。
- **换机器容易**：runner 装好、Cookie 配好即可，本机只需要一个 `gh workflow run`。

代价是依赖 runner 在线。现在本机触发保证了「触发时机器刚醒」，此时 runner 必然在线，矛盾解开。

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

### 三、装本机触发器（一次性）

```bash
# 1. 脚本已在 ~/.glados-checkin/trigger-checkin.sh，先手动试一次
bash ~/.glados-checkin/trigger-checkin.sh && tail -3 ~/.glados-checkin/trigger.log

# 2. plist 已在 ~/Library/LaunchAgents/com.wuleiyuan.glados-trigger.plist，装成常驻
launchctl bootout gui/501/com.wuleiyuan.glados-trigger 2>/dev/null
launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.wuleiyuan.glados-trigger.plist

# 3. 确认四个班次已注册
launchctl print gui/501/com.wuleiyuan.glados-trigger | grep -A3 calendarinterval
```

plist 里的 `StartCalendarInterval` 是四班：08:30 / 10:30 / 13:30 / 21:30。要改时间直接编辑 plist 后重新 `bootout` + `bootstrap`。

> `launchctl bootstrap` 必须在真实登录会话里跑。在受限 shell 里会报 `Bootstrap failed: 5: Input/output error`。

### 四、日常

- 什么都不用做。北京时间 08:30 / 10:30 / 13:30 / 21:30 本机自动触发，GitHub 上执行签到（已签则秒退），22:23 自动巡检推送。
- 想手动跑一次：
  - 签到：`bash ~/.glados-checkin/trigger-checkin.sh`，或 Actions → **checkin** → Run workflow，`mode` 选 `browser`（立即签）/ `probe`（只自检链路，不点签到）
  - 巡检与诊断：Actions → **run** → Run workflow，`mode` 选 `monitor`（只巡检）/ `api`（云端 API 诊断，故意暴露真实 `code:5`）
- 看本机触发记录：`tail -20 ~/.glados-checkin/trigger.log`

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
| `.github/workflows/checkin.yml` | 签到：self-hosted runner + 真实 Chrome；`schedule` 事件一律尝试，主要由本机触发 |
| `.github/workflows/run.yml` | 巡检与诊断：`monitor`（22:23 推送）/ `api-diagnostic`（手动看 code:5） |
| `~/Library/LaunchAgents/com.wuleiyuan.glados-trigger.plist` | 本机触发器：08:30 / 10:30 / 13:30 / 21:30 调 `gh workflow run` |
| `~/.glados-checkin/trigger-checkin.sh` | 触发脚本：等网络 → 查重 → `gh workflow run checkin.yml`，日志在 `~/.glados-checkin/trigger.log` |

[glados]: https://github.com/glados-network/GLaDOS
[checkin]: https://glados.rocks/console/checkin
[pushplus]: https://www.pushplus.plus/
