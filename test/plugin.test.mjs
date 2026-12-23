import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { redeemReceipt, siteClient } from "../client.mjs"
import IosiosaiPlugin, { DISPLAY_NAME, PROVIDER } from "../index.mjs"
import { modelEntry } from "../models.mjs"
import { parseBotReply, shanghaiDay, telegramCheckin } from "../telegram-checkin.mjs"
import { BOT, normalizeSession, parseTelegramSessionCredentials } from "../telegram-client.mjs"

function makeFakeStringSession() {
  const dc = Buffer.from([2])
  const ip = Buffer.from([149, 154, 167, 50])
  const port = Buffer.alloc(2)
  port.writeUInt16BE(443, 0)
  const key = Buffer.alloc(256, 0x42)
  return "1" + Buffer.concat([dc, ip, port, key]).toString("base64")
}

function jsonResp(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

test("parseBotReply parses real @iosiosai_bot claim, tilde already-checked-in, and newbie gift formats", () => {
  assert.equal(BOT.username, "iosiosai_bot")
  assert.equal(BOT.id, "9206466789")

  // Real @iosiosai_bot message 1190 format (with space before `+100 积分` and duduplus.cv footer)
  const claimMsg = [
    "签到成功！ +100 积分（连续 1 天）",
    "",
    "你的 100 积分兑换码：",
    "a1b2c3d4e5f60718293a4b5c6d7e8f90",
    "",
    "登录 duduplus.cv → 打开「兑换」页输入，或直接点下面按钮。请尽快使用。",
  ].join("\n")
  const parsedClaim = parseBotReply(claimMsg)
  assert.deepEqual(parsedClaim, {
    kind: "claimed",
    points: 100,
    streak: 1,
    code: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
  })

  // Real @iosiosai_bot message 1191 format (`今天已经签到过了，明天再来～`)
  const parsedAlready = parseBotReply("今天已经签到过了，明天再来～")
  assert.deepEqual(parsedAlready, { kind: "already" })

  const parsedAlreadyWithStreak = parseBotReply("今天已经签到过了，明天再来～ 当前连续签到：5 天")
  assert.deepEqual(parsedAlreadyWithStreak, { kind: "already", streak: 5 })

  // Real @iosiosai_bot message 1154 newbie gift format
  const giftMsg = "🎁 新人礼包\n兑换码：11223344556677889900AABBCCDDEEFF\n面值：100"
  assert.deepEqual(parseBotReply(giftMsg), {
    kind: "gift",
    code: "11223344556677889900aabbccddeeff",
    points: 100,
  })
})

test("Telegram session parsing and model protocol selection work accurately", () => {
  const sessionStr = makeFakeStringSession()
  const norm = normalizeSession(sessionStr)
  assert.ok(norm.startsWith("1"))

  const parsed = parseTelegramSessionCredentials({
    telegramSession: JSON.stringify({
      api_id: 34648609,
      api_hash: "0123456789abcdef0123456789abcdef",
      user_id: "7700574736",
      proxy: "socks5://127.0.0.1:17895",
      session: sessionStr,
    }),
  })
  assert.equal(parsed.apiId, 34648609)
  assert.equal(parsed.userId, "7700574736")
  assert.equal(parsed.proxy, "socks5://127.0.0.1:17895")

  // GPT models route via @ai-sdk/openai (/v1/responses), DeepSeek/Qwen route via @ai-sdk/openai-compatible
  const gptEntry = modelEntry({ id: "gpt-6.1-sol" }, "https://api.duduplus.cv/v1")
  assert.equal(gptEntry.api.npm, "@ai-sdk/openai")
  assert.equal(gptEntry.reasoning, true)
  assert.ok(gptEntry.variants.high)

  const dsEntry = modelEntry({ id: "deepseek-v4-flash" }, "https://api.duduplus.cv/v1")
  assert.equal(dsEntry.api.npm, "@ai-sdk/openai-compatible")
})

test("telegramCheckin sends `/start invite` when menu missing, clicks `checkin`, and redeems both daily + newbie gift codes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iosiosai-tg-test-"))
  try {
    const nowMs = Date.UTC(2026, 11, 22, 10, 0, 0)
    const serverSec = Math.floor(nowMs / 1000)
    const startCalls = []
    let clickedId = 0
    const redeemedCodes = []
    let historyRows = []

    const fakeConnect = async () => ({
      userId: "7700574736",
      async serverTime() {
        return serverSec
      },
      async history() {
        return historyRows
      },
      async sendStart(arg = "") {
        startCalls.push(arg)
        if (arg === "invite") {
          historyRows = [
            {
              id: 10,
              incoming: {
                id: 10,
                date: serverSec,
                text: "🎁 新人礼包\n兑换码：ffffffff000000001111111122222222\n面值：100",
                buttons: [],
              },
            },
            {
              id: 11,
              incoming: {
                id: 11,
                date: serverSec,
                text: "👋 你好！\n✅ 每日签到 +100（连签 3 天起 +300）",
                buttons: [{ label: "✅ 每日签到", data: "636865636b696e" }],
              },
            },
          ]
        }
      },
      async click(msgId) {
        clickedId = msgId
        historyRows.push({
          id: 12,
          incoming: {
            id: 12,
            date: serverSec + 1,
            text: "签到成功！ +300 积分（连续 3 天）\n\n你的 300 积分兑换码：\naaaaaaaa11111111bbbbbbbb22222222\n\n登录 duduplus.cv → 打开「兑换」页输入。",
            buttons: [],
          },
        })
        return ""
      },
      async close() {},
    })

    const runner = telegramCheckin(dir, {
      connect: fakeConnect,
      now: () => nowMs,
      pollMs: 10,
      timeoutMs: 5_000,
    })

    const res = await runner.run(
      { userId: "7700574736" },
      {
        accountScope: "42",
        redeem: async code => {
          redeemedCodes.push(code)
          return redeemReceipt({
            type: "balance",
            value: code.startsWith("ffffffff") ? 1.0 : 3.0,
            new_balance: 14.0,
          })
        },
        redeemHistory: async () => [],
      },
    )

    assert.deepEqual(startCalls, ["invite"])
    assert.equal(clickedId, 11)
    assert.deepEqual(redeemedCodes, [
      "ffffffff000000001111111122222222",
      "aaaaaaaa11111111bbbbbbbb22222222",
    ])
    assert.equal(res.outcome, "claimed")
    assert.equal(res.credit, 4) // $3.00 daily + $1.00 newbie gift
    assert.equal(res.streak, 3)
    assert.equal(res.until, shanghaiDay(nowMs).resetsAt)
    assert.match(res.message, /\$4\.00/)

    // Second run on the same day holds without reconnecting or clicking
    const heldRes = await runner.run(
      { userId: "7700574736" },
      {
        accountScope: "42",
        redeem: async () => {
          throw new Error("should not redeem twice")
        },
      },
    )
    assert.equal(heldRes.outcome, "done")
    assert.equal(heldRes.streak, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("telegramCheckin falls back to `/checkin` command if bot does not return an inline button menu", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iosiosai-cmd-test-"))
  try {
    const nowMs = Date.UTC(2026, 11, 22, 11, 0, 0)
    const serverSec = Math.floor(nowMs / 1000)
    let sentCheckinCmd = false
    let historyRows = []

    const runner = telegramCheckin(dir, {
      now: () => nowMs,
      pollMs: 10,
      timeoutMs: 3_000,
      connect: async () => ({
        userId: "7700574736",
        async serverTime() {
          return serverSec
        },
        async history() {
          return historyRows
        },
        async sendStart() {
          historyRows = [
            {
              id: 20,
              incoming: {
                id: 20,
                date: serverSec,
                text: "👋 欢迎！这里是 ai-bot 积分机器人。",
                buttons: [],
              },
            },
          ]
        },
        async sendCheckinCommand() {
          sentCheckinCmd = true
          historyRows.push({
            id: 21,
            incoming: {
              id: 21,
              date: serverSec + 1,
              text: "签到成功！ +100 积分（连续 1 天）\n\n你的 100 积分兑换码：\n1234567890abcdef1234567890abcdef",
              buttons: [],
            },
          })
        },
        async close() {},
      }),
    })

    const res = await runner.run(
      { userId: "7700574736" },
      {
        accountScope: "99",
        redeem: async code => {
          assert.equal(code, "1234567890abcdef1234567890abcdef")
          return { type: "balance", credit: 1.5 }
        },
        redeemHistory: async () => [],
      },
    )

    assert.equal(sentCheckinCmd, true)
    assert.equal(res.outcome, "claimed")
    assert.equal(res.credit, 1.5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("IosiosaiPlugin end-to-end: email/password + Telegram login, models, usage windows, action & checkin redemption", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iosiosai-plugin-test-"))
  try {
    const sessionStr = makeFakeStringSession()
    const nowMs = Date.now()
    const serverSec = Math.floor(nowMs / 1000)
    let balance = 12.5
    const redeemed = []
    let lastResponsesAuth = ""

    const mockFetch = async (input, init = {}) => {
      const reqUrl = input instanceof Request ? input.url : String(input)
      const u = new URL(reqUrl)
      const method = (init.method || (input instanceof Request ? input.method : "GET")).toUpperCase()

      if (u.pathname === "/api/v1/settings/public") {
        return jsonResp({
          code: 0,
          data: {
            turnstile_enabled: false,
            tencent_captcha_enabled: false,
            aliyun_captcha_enabled: false,
            login_agreement_enabled: false,
          },
        })
      }
      if (u.pathname === "/api/v1/auth/login" && method === "POST") {
        return jsonResp({
          code: 0,
          data: {
            access_token: "panel_jwt_token_123",
            refresh_token: "refresh_tok_456",
            expires_in: 7200,
            user: { id: 77, email: "user@example.com" },
          },
        })
      }
      if (u.pathname === "/api/v1/auth/me") {
        return jsonResp({
          code: 0,
          data: { id: 77, email: "user@example.com", balance },
        })
      }
      if (u.pathname === "/api/v1/groups/available") {
        return jsonResp({
          code: 0,
          data: [
            { id: 1, name: "默认分组", status: "active", platform: "openai", rate_multiplier: 1, balance_source: "wallet" },
          ],
        })
      }
      if (u.pathname === "/api/v1/keys" && method === "GET") {
        return jsonResp({
          code: 0,
          data: {
            items: [{ id: 5, name: "default", key: "sk-iosiosai-test-key", group_id: 1, status: "active" }],
            page: 1,
            page_size: 100,
            total: 1,
            pages: 1,
          },
        })
      }
      if (u.pathname === "/api/v1/redeem/history") {
        return jsonResp({ code: 0, data: { items: redeemed.map(c => ({ code: c, value: 2.0 })) } })
      }
      if (u.pathname === "/api/v1/redeem" && method === "POST") {
        const body = JSON.parse(init.body)
        redeemed.push(body.code)
        balance += 2.0
        return jsonResp({
          code: 0,
          data: { type: "balance", value: 2.0, new_balance: balance },
        })
      }
      if (u.pathname === "/v1/models") {
        return jsonResp({
          data: [
            { id: "gpt-6.1-sol", display_name: "gpt-6.1-sol" },
            { id: "deepseek-v4-flash", display_name: "deepseek-v4-flash" },
          ],
        })
      }
      if (u.pathname === "/v1/usage") {
        return jsonResp({
          balance,
          planName: "钱包余额",
          unit: "USD",
          usage: {
            total: { actual_cost: 3.5 },
            today: { actual_cost: 0.25, requests: 8, total_tokens: 12000 },
          },
        })
      }
      if (u.pathname === "/v1/responses" && method === "POST") {
        const h = new Headers(init.headers)
        lastResponsesAuth = h.get("authorization") || ""
        return jsonResp({ id: "resp_1", output: [{ type: "message", content: [] }] })
      }

      throw new Error(`Unexpected fetch: ${method} ${reqUrl}`)
    }

    const fakeTgConnect = async () => ({
      userId: "7700574736",
      async serverTime() {
        return serverSec
      },
      async history() {
        return [
          {
            id: 50,
            incoming: {
              id: 50,
              date: serverSec,
              text: "签到成功！ +100 积分（连续 4 天）\n\n你的 100 积分兑换码：\ncafebabecafebabecafebabecafebabe",
              buttons: [],
            },
          },
        ]
      },
      async close() {},
    })

    const plugin = await IosiosaiPlugin(
      { directory: dir },
      {
        fetch: mockFetch,
        telegramOptions: { connect: fakeTgConnect, now: () => nowMs },
      },
    )

    assert.equal(plugin.provider.id, PROVIDER)
    assert.ok(plugin.auth.icon.startsWith("data:image/png;base64,"))

    const cfg = {}
    await plugin.config(cfg)
    assert.equal(cfg.provider.iosiosai.name, DISPLAY_NAME)
    assert.equal(cfg.provider.iosiosai.api, "https://api.duduplus.cv/v1")

    // Authorize via Method 0 (email + password + Telegram session)
    const authRes = await plugin.auth.methods[0].authorize({
      email: "user@example.com",
      password: "secretPassword123",
      telegramSession: sessionStr,
      telegramApiId: "34648609",
      telegramApiHash: "0123456789abcdef0123456789abcdef",
      telegramProxy: "socks5://127.0.0.1:17895",
    })
    assert.equal(authRes.type, "success")
    assert.equal(authRes.key, "sk-iosiosai-test-key")
    assert.equal(authRes.telegram.userId, "7700574736")

    const getAuth = async () => authRes

    // Run daily check-in -> redeems code into duduplus balance (+2.00 USD)
    const checkinRes = await plugin.auth.checkin(getAuth)
    assert.equal(checkinRes.outcome, "claimed")
    assert.equal(checkinRes.credit, 2)
    assert.equal(checkinRes.streak, 4)
    assert.deepEqual(redeemed, ["cafebabecafebabecafebabecafebabe"])

    // Check usage windows
    const usageRes = await plugin.auth.usage(getAuth)
    assert.equal(usageRes.balance, "14.50 USD")
    assert.equal(usageRes.windows[0].name, "账户额度")
    assert.equal(usageRes.windows[0].balance, 14.5)
    assert.equal(usageRes.windows.some(w => w.name === "Telegram 签到" && /连签 4 天/.test(w.display)), true)
    assert.equal(usageRes.actions?.[0]?.id, "telegram-checkin")

    // Check models & loader
    const catalog = await plugin.provider.models(cfg.provider.iosiosai, { auth: authRes })
    assert.ok(catalog["gpt-6.1-sol"])
    assert.ok(catalog["deepseek-v4-flash"])

    const loaded = await plugin.auth.loader(getAuth)
    await loaded.fetch("https://api.duduplus.cv/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: [{ role: "user", content: "hello" }] }),
    })
    assert.equal(lastResponsesAuth, "Bearer sk-iosiosai-test-key")

    // Direct client validation
    const c = siteClient("https://api.duduplus.cv", "https://api.duduplus.cv/v1", undefined, mockFetch)
    const prof = await c.profile("panel_jwt_token_123")
    assert.equal(prof.balance, 14.5)

    // Agent2API optionDefinitions contract: every auth.options[].key must match /^[a-z0-9_-]{1,40}$/
    const OPTION_KEY_RE = /^[a-z0-9_-]{1,40}$/
    assert.ok(Array.isArray(plugin.auth.options) && plugin.auth.options.length === 3)
    for (const opt of plugin.auth.options) {
      assert.match(opt.key, OPTION_KEY_RE, `option key "${opt.key}" must be lowercase snake/kebab case`)
      assert.ok(typeof opt.label === "string" && opt.label.length > 0 && opt.label.length <= 60)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
