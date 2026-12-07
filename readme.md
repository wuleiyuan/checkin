# Checkin

GLaDOS [签到控制台][checkin] 的自动签到与兜底巡检方案。

([GLaDOS][glados] 可用邀请码: `MW4DK-O0RSF-C7AOU-EN1MP`, 双方都有奖励天数)

> **重要（2026-11-19 修订）**：本仓库的 GitHub Actions **不再定时签到**，只负责**兜底巡检 + 告警 + 手动诊断**。
> 真正的签到在**你本机真实 Chrome** 里完成。原因见下方「为什么签到搬离 GitHub Actions」。

## 它怎么工作

| 环节 | 在哪里跑 | 做什么 |
| --- | --- | --- |
| **真签到** | 你的 Mac（本机真实 Chrome） | launchd 08:30 / 09:30 / 21:30 / 21:45 + WorkBuddy 自动化，用真实浏览器渲染 Cloudflare Turnstile 后点 Checkin |
| **兜底巡检** | 本仓库 GitHub Actions，每天北京时间 **22:23**（UTC 14:23） | 核对积分流水，判断当天该不该签的那天有没有签到记录；漏签 / Cookie 失效才推送，**已签静默不打扰** |
| **手动诊断** | 本仓库 Actions 手动触发 | 看云端签到返回的真实 `code:5` 原始结果 |

**为什么签到搬离 GitHub Actions**：GLaDOS 自 2026-11 起要求 Cloudflare Turnstile token。GitHub 托管 runner 是数据中心 IP，CF 的 pat 端点返回 401、Turnstile 组件不渲染、token 恒为 0 → 接口返回 `code:5`。这不是代码 bug，改代码修不了；过去靠 `EXPECT_TURNSTILE_BLOCK` 把 `code:5` 记成「跳过」让 Actions 变绿，属于自欺（绿了但没签到），现已移除该班次。

## 使用说明

### 一、本地签到（真正干活的）

在你的 Mac 上用真实 Chrome 登录 [GLaDOS 签到控制台][checkin] 完成签到，并配置 launchd 定时（08:30 / 09:30 / 21:30 / 21:45）+ WorkBuddy 自动化。自动签到是否真的成功，以**本机 `state.json` 的 `lastAutoDate`** 为准——云端流水只能证明「账号那天签到了」，不能证明是程序签的（手动补签记录一样）。

### 二、云端巡检与告警（本仓库）

1. Fork 这个仓库。
2. 登录 [GLaDOS][glados]，用 DevTools → Application → Cookies 复制**全部四枚 Cookie**：`koa:sess`、`koa:sess.sig`、`gld:sess`、`gld:sess.sig`。
3. 在仓库 **Settings → Secrets and variables → Actions** 添加 Secret `GLADOS`，值为上面四枚 Cookie 拼成的字符串（注意：是 `GLADOS`，不是 `GLADOS_COOKIE`）。本地签到用的 `cookie.txt` 也要同步更新。
4. **启用 Actions**。仓库自带每天北京时间 22:23（UTC 14:23）的巡检 schedule，已签到时静默绿灯，真漏签 / Cookie 失效才推送。
5. 如需推送通知，用 [PushPlus][pushplus]，添加 Token 到 Secret `NOTIFY`。
6. 手动诊断：Actions → Run workflow，`mode` 选 `checkin` 可看到云端真实 `code:5`；默认 `monitor` 只跑巡检。

> GitHub schedule 常延迟数小时（实测 2026-11-15 从 UTC 14:23 延迟到 19:50）。巡检按北京时间判断：00:00–08:59 运行核对**昨日**，09:00 及以后核对**当日**，避免凌晨误报漏签。
> Cookie 有效期通常一个月左右；仓库连续 60 天无提交时 Actions 定时任务会被自动暂停。收到「Cookie 已失效」推送时，重新登录抓取四枚 Cookie 并更新 Secret `GLADOS`。

### 三、想让 GitHub 自己签到（唯一正当路径）

只能用 **self-hosted runner**（家宽住宅 IP + 真实 Chrome，不要用会睡眠的 Mac）：

1. 在常开设备上装 actions runner，label 加 `glados`。
2. 把 `.github/workflows/run.yml` 的 `runs-on` 改为 `[self-hosted, glados]`。
3. 在 `schedule` 里加回 `cron: '17 0 * * *'`（北京时间 08:17）。

浏览器里拿到的实时 `TURNSTILE_TOKEN` 也可存成 Secret 供手动诊断注入，但有效期极短，不适合长期无人值守。

## 结果判定

GLaDOS 在 Cookie 失效/未授权时**依然返回 HTTP 200**，响应体为 `{"code":-2,"message":"没有权限"}`。因此绝不能靠 HTTP 状态码或「有没有抛异常」判断成败，只能看响应体里的 `code`：

| code | 含义 | 通知标题 | Actions |
| --- | --- | --- | --- |
| `0` | 签到成功 | 签到成功 ✅ | 绿色 |
| `1` | 今日已签到 | 今日已签到（重复执行） | 绿色 |
| `5` | Cloudflare Turnstile 人机验证未过（`reason: turnstile`, `retryable: true`） | 签到失败 ❌ 需要 Cloudflare 人机验证 | **红色**（手动诊断）/ 已移除定时班次 |
| `-2` | Cookie 失效/未授权 | 签到失败 ❌ Cookie 已失效 | **红色** |
| 其他 | 未知错误 | 签到失败 ❌ (code=…) | **红色** |

签到失败时进程退出码为 1，Actions 会变红，不会再出现「提示成功但其实没签到」的假绿灯。云端脚本会换全新 nonce 重试 3 次（`code:5` / `retryable` 时），并对每个请求做超时 + 指数退避、双域名（glados.rocks 主 / glados.network 备）轮询。

巡检侧（`monitor.js`）的判定另有一套口径：按积分流水 `GET /api/user/points` 的 `history[]` 里 `detail == 目标日(Asia/Shanghai)` 且 `business == system:checkin` 记录判定；已签静默绿灯，未签 / Cookie 失效推送，接口不可用变红但不推送（不制造假报警）。

## 2026-11 签到前置流程（逆向自官方前端 JS）

1. `GET /api/user/checkin/challenge` → `{ nonce, ttl, turnstile: sitekey }`
2. `proof = SHA-256(nonce + '.glados-observe-v1')` 的 hex
3. 浏览器渲染 Cloudflare Turnstile 组件拿到 token
4. `POST /api/user/checkin  { nonce, proof, tsState, turnstile }`

本仓库脚本能完成 1、2、4，但 CI 里生成不了第 3 步的 token；这正是云端签到必然 `code:5` 的根因。

[glados]: https://github.com/glados-network/GLaDOS
[checkin]: https://glados.rocks/console/checkin
[pushplus]: https://www.pushplus.plus/
