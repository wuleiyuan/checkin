/**
 * GLaDOS 自动签到 —— 浏览器执行版（self-hosted runner 专用）
 *
 * 与 main.js 的区别：
 *   main.js 是纯 API 请求，无法生成 Cloudflare Turnstile token，托管 runner 上必然 code:5。
 *   本脚本在「本机真实 Chrome」里跑完整流程：真实浏览器渲染 Turnstile → 点 Checkin → 读接口返回。
 *   Turnstile 是正常通过的，不是绕过：真实浏览器 + 住宅/家宽 IP + 无自动化标记。
 *
 * 为什么必须是「手动 spawn 的普通 Chrome + CDP」而不是 playwright launch：
 *   实测 playwright 直接 launch 带自动化标记 → code:4 device-mismatch（判 Bot）。
 *   spawn 普通 Chrome 进程再用 connectOverCDP 接管，才是干净的浏览器指纹。
 *
 * 前置条件（self-hosted runner 机器上）：
 *   1. 已安装 Google Chrome：/Applications/Google Chrome.app
 *   2. npm ci 装好 playwright-core
 *   3. 环境变量 GLADOS = 四枚 Cookie（koa:sess、koa:sess.sig、gld:sess、gld:sess.sig）
 *      本脚本会把 Cookie 写进浏览器上下文，不需要 cookie.txt 文件。
 *   4. runner 进程能访问本机回环端口（默认 9334，可用 CHECKIN_PORT 覆盖）
 *
 * 判定口径（沿用 2026-11-14 原则）：
 *   只有 code === 0 才算「本脚本签到成功」。
 *   code 1 = 今日已签到（可能是别人签的，不算本脚本成功，但账号没漏签）。
 *   code 5 = Turnstile 未过；code 4 = 设备校验；code -2 = Cookie 失效。
 *   失败时 process.exitCode = 1，让 Actions 变红。
 */

import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright-core'

const BASE = path.dirname(new URL(import.meta.url).pathname)
// 本机保底的 checkin.js 占用 9333；两个脚本都会清理端口上的残留 Chrome，
// 用同一个端口会互相 kill，所以这里固定走 9334。
const PORT = Number(process.env.CHECKIN_PORT || 9334)
const CHROME =
  process.env.CHROME_PATH ||
  (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : 'google-chrome')
// Chrome 用户目录默认放在工作区外：self-hosted runner 每次 checkout 会 git clean
// 工作区，若放工作区内会每次重建全新 profile，容易触发 GLaDOS 的设备校验(code:4)。
const PROFILE =
  process.env.CHECKIN_PROFILE || path.join(os.homedir(), '.glados-checkin', 'chrome-profile')
const UA =
  process.env.GLADOS_USER_AGENT ||
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36'

// CDP 走本机回环，必须清掉代理变量，否则会被本机代理劫持
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
  delete process.env[k]
}
process.env.NO_PROXY = '127.0.0.1,localhost'

const stamp = () => new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })
const log = (msg) => console.log(`[${stamp()}] ${msg}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 清掉上次异常退出留下的、仍占着调试端口的 Chrome
const killStaleChrome = () => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return
  let pids = []
  try {
    pids = execFileSync('lsof', ['-ti', `tcp:${PORT}`], { encoding: 'utf8' })
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
  } catch {
    return
  }
  for (const pid of [...new Set(pids)]) {
    try {
      process.kill(Number(pid), 'SIGTERM')
    } catch {}
  }
  if (pids.length) log(`已清理 ${pids.length} 个残留的 ${PORT} 端口进程`)
}

const cdpReady = () =>
  new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT}/json/version`, (res) => {
      let d = ''
      res.on('data', (c) => (d += c))
      res.on('end', () => resolve(d.includes('Browser')))
    })
    req.on('error', () => resolve(false))
    req.setTimeout(2000, () => {
      req.destroy()
      resolve(false)
    })
  })

const parseCookies = (str) =>
  str
    .split(';')
    .map((part) => {
      const [name, ...rest] = part.trim().split('=')
      return {
        name: name.trim(),
        value: rest.join('=').trim(),
        domain: 'glados.rocks',
        path: '/',
        httpOnly: true,
        secure: false,
        sameSite: 'Lax',
      }
    })
    .filter((c) => c.name && c.value)

const gotoWithRetry = async (page, url, attempts = 3) => {
  let lastErr
  for (let i = 0; i < attempts; i++) {
    try {
      return await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
    } catch (e) {
      lastErr = e
      const transient =
        /ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ERR_PROXY|ERR_ADDRESS_UNREACHABLE|ERR_ABORTED|frame was detached|Timeout|timeout/i.test(
          e.message || ''
        )
      if (!transient || i === attempts - 1) throw e
      log(`⚠️ 页面加载网络异常，${10 * (i + 1)}s 后重试（${i + 1}/${attempts - 1}）`)
      await sleep(10000 * (i + 1))
    }
  }
  throw lastErr
}

const fail = (reason) => {
  log(`❌ ${reason}`)
  process.exitCode = 1
}

async function main() {
  log('=== 开始签到（self-hosted runner / 真实 Chrome）===')

  const cookie = (process.env.GLADOS || '').trim()
  if (!cookie) {
    fail('未配置 Cookie：环境变量 GLADOS 为空（请在仓库 Secrets 添加 GLADOS）')
    return
  }
  if (!/gld:sess=/.test(cookie)) {
    fail('Cookie 不完整：缺 gld:sess。需要四枚：koa:sess、koa:sess.sig、gld:sess、gld:sess.sig')
    return
  }
  const cookies = parseCookies(cookie)

  const probeOnly = process.env.CHECKIN_PROBE === '1'
  // 已签到也强制点一次：用于验证「点击 → 接口返回」链路是否通。
  // 服务端对重复签到返回 code=1，不会重复加分，也不会产生副作用。
  const force = process.env.CHECKIN_FORCE === '1'
  let child
  let browser

  try {
    killStaleChrome()
    await sleep(1000)

    fs.mkdirSync(PROFILE, { recursive: true })
    const args = [
      `--user-data-dir=${PROFILE}`,
      `--remote-debugging-port=${PORT}`,
      '--no-sandbox',
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
      '--window-position=10000,10000',
      '--window-size=1280,900',
      'about:blank',
    ]
    child = spawn(CHROME, args, { detached: true, stdio: 'ignore' })
    child.unref()
    log(`Chrome 已启动（${CHROME}）`)

    let ready = false
    for (let i = 0; i < 30; i++) {
      await sleep(1000)
      if (await cdpReady()) {
        ready = true
        break
      }
    }
    if (!ready) {
      fail('Chrome 调试端口未就绪（检查 CHROME_PATH 是否正确）')
      return
    }

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
    const ctx = browser.contexts()[0] || (await browser.newContext())
    ctx.setDefaultTimeout(60000)
    await ctx.addCookies(cookies)
    const page = ctx.pages()[0] || (await ctx.newPage())

    let result = null
    page.on('response', async (r) => {
      const u = r.url()
      if (u.includes('/api/user/checkin') && !u.includes('challenge')) {
        try {
          result = JSON.parse(await r.text())
        } catch {}
      }
    })

    await gotoWithRetry(page, 'https://glados.rocks/console/checkin')

    const todayCheckin = async () => {
      const pointsRes = await page.evaluate(async () => {
        const r = await fetch('/api/user/points', { credentials: 'include' })
        return await r.json()
      })
      const list = pointsRes?.history || []
      return list.find((x) => x.detail === todayStr() && /checkin/i.test(x.business || '')) || null
    }

    let preChecked = null
    try {
      preChecked = await todayCheckin()
      if (preChecked && !probeOnly && !force) {
        log(`⏭️ 今日已签到（流水确认 +${preChecked.change} 分，余额 ${preChecked.balance}）。`)
        log('   ℹ️ 账号未漏签。若期望「本脚本完成签到」，说明今日签到已由其它端/人工完成。')
        // 账号已签 → 不是失败，Actions 保持绿色；但明确标注来源，不谎称自动成功
        return
      }
    } catch (e) {
      log(`积分流水预检失败（不影响主流程）：${e.message}`)
    }

    // 等 Turnstile token（真实浏览器通常 3-8 秒）
    let tokenLen = 0
    for (let i = 0; i < 14; i++) {
      await sleep(2500)
      tokenLen = await page.evaluate(
        () => document.querySelector('input[name="cf-turnstile-response"]')?.value?.length || 0
      )
      if (tokenLen > 0) break
    }
    log(`Turnstile token 长度: ${tokenLen}`)

    const btn = page.getByRole('button', { name: /^Checkin$/i }).first()
    const btnCount = await btn.count()

    if (probeOnly) {
      // 登录态必须靠接口证明：/api/user/points 能取到 history 才算真登录
      let loginOk = false
      let pointsNote = '接口无返回'
      try {
        const pr = await page.evaluate(async () => {
          const r = await fetch('/api/user/points', { credentials: 'include' })
          return { status: r.status, body: await r.json() }
        })
        loginOk = pr.status === 200 && Array.isArray(pr.body?.history)
        pointsNote = loginOk
          ? `积分接口 200，余额 ${pr.body?.points ?? '?'}`
          : `积分接口 ${pr.status}，返回 ${JSON.stringify(pr.body).slice(0, 120)}`
      } catch (e) {
        pointsNote = `积分接口异常：${e.message}`
      }
      log(
        `🧪 链路自检：登录态 ${loginOk ? '✅' : '❌'}（${pointsNote}）/ Turnstile token ${
          tokenLen > 0 ? `✅(${tokenLen})` : '⚠️(0)'
        } / Checkin 按钮 ${btnCount ? '✅ 存在' : '⚠️ 已隐藏'}`
      )
      if (!loginOk) fail('登录态无效：Cookie 可能已失效，请重新抓四枚 Cookie')
      return
    }

    if (!btnCount) {
      try {
        const hit = await todayCheckin()
        if (hit) {
          log(`⏭️ Checkin 按钮已隐藏，流水确认今日已签到（+${hit.change} 分）。账号未漏签。`)
          return
        }
        fail('未找到 Checkin 按钮，且积分流水里今天没有签到记录')
      } catch (e) {
        fail(`未找到 Checkin 按钮，且流水查询失败：${e.message}`)
      }
      return
    }

    if (tokenLen === 0) {
      fail('Turnstile token 未生成（token 长度 0）——真实浏览器仍被拦，检查网络/IP 是否被 CF 标记')
      return
    }

    log('点击 Checkin…')
    await btn.click()

    for (let i = 0; i < 15 && !result; i++) await sleep(4000)

    if (!result) {
      fail('未捕获签到接口返回')
      return
    }

    const code = result.code
    const msg = result.message || ''
    if (code === 0) {
      // /api/user/checkin 成功时返回 { code:0, points:<本次得分>, ... }
      // 余额在 /api/user/points 的 points 字段，签完再查一次拿准确值
      let bal = '?'
      try {
        const p2 = await page.evaluate(async () => {
          const r = await fetch('/api/user/points', { credentials: 'include' })
          return await r.json()
        })
        bal = p2?.points ?? '?'
      } catch {}
      log(`✅ 签到成功：+${result.points} 积分，余额 ${bal}${result.streak ? `，连续 ${result.streak} 天` : ''}`)
    } else if (code === 1 || /already|repeat|已签/i.test(msg)) {
      log(`⏭️ 接口返回今日已签到（code=1）：${msg}`)
    } else if (code === 5) {
      fail(`Cloudflare 验证未通过（code=5）：${msg}`)
    } else if (code === 4) {
      fail(`设备校验不通过（code=4）：${msg}`)
    } else if (code === -2) {
      fail(`Cookie 已失效（code=-2）：${msg}。请重新抓四枚 Cookie 更新 Secret GLADOS`)
    } else {
      fail(`未定义返回 code=${code}：${JSON.stringify(result).slice(0, 300)}`)
    }
  } catch (e) {
    fail(`异常：${e.message}`)
  } finally {
    try {
      if (browser) await browser.close()
    } catch {}
    try {
      if (child && child.pid) process.kill(child.pid, 'SIGTERM')
    } catch {}
  }
  log('=== 结束 ===')
}

main()
