import { createHash, randomUUID } from "node:crypto"
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { telegramTransport } from "./telegram-client.mjs"

const DAY = 86_400_000
const SHANGHAI_OFFSET = 8 * 3_600_000
const RETRY = 10 * 60_000
const CODE_HEX = /^[0-9a-f]{32}$/i

// Matches @iosiosai_bot check-in receipts (note: @iosiosai_bot puts a space before `+100 积分`: `签到成功！ +100 积分（连续 1 天）`)
const CLAIM_RECEIPT =
  /^签到成功[！!]\s*\+((?:0|[1-9][0-9]{0,8}))\s*积分[（(]连续\s*([1-9][0-9]{0,5})\s*天[）)][\s\S]*?(?:你的\s*\d+\s*积分)?兑换码[：:]\s*([0-9a-f]{32})\b/iu

// Matches @iosiosai_bot newbie / bonus gift receipts (`🎁 新人礼包\n兑换码：<32hex>\n面值：100`)
const GIFT_RECEIPT =
  /^(?:🎁\s*)?(?:新人礼包|邀请奖励|阶梯奖励)[\s\S]*?兑换码[：:]\s*([0-9a-f]{32})\b(?:[\s\S]*?面值[：:]\s*(\d+))?/iu

// Matches @iosiosai_bot already-checked-in notice (`今天已经签到过了，明天再来～` or `。/！`)
const ALREADY_RECEIPT =
  /^今天已经签到过了，明天再来[～~。！!.\s]*(?:当前连续签到[：:]\s*(\d+)\s*天)?$/u

const matchesCheckinButton = button => /每日签到/.test(button.label) && button.data === "636865636b696e"
const sanitizeBotNotice = text =>
  String(text ?? "")
    .replace(/[0-9a-f]{32}/gi, "<已脱敏>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)

export function shanghaiDay(ms = Date.now()) {
  const shifted = new Date(ms + SHANGHAI_OFFSET)
  const y = shifted.getUTCFullYear()
  const m = shifted.getUTCMonth()
  const d = shifted.getUTCDate()
  const start = Date.UTC(y, m, d) - SHANGHAI_OFFSET
  const pad = value => String(value).padStart(2, "0")
  return {
    date: `${y}-${pad(m + 1)}-${pad(d)}`,
    start,
    resetsAt: start + DAY,
  }
}

export function parseBotReply(text) {
  if (typeof text !== "string") return undefined
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 768) return undefined
  const claimed = CLAIM_RECEIPT.exec(trimmed)
  if (claimed) {
    return {
      kind: "claimed",
      points: Number(claimed[1]),
      streak: Number(claimed[2]),
      code: claimed[3].toLowerCase(),
    }
  }
  const already = ALREADY_RECEIPT.exec(trimmed)
  if (already) {
    return {
      kind: "already",
      ...(already[1] !== undefined ? { streak: Number(already[1]) } : {}),
    }
  }
  const gift = GIFT_RECEIPT.exec(trimmed)
  if (gift) {
    return {
      kind: "gift",
      code: gift[1].toLowerCase(),
      ...(gift[2] !== undefined ? { points: Number(gift[2]) } : {}),
    }
  }
  return undefined
}

const codeHashOf = code => createHash("sha256").update(code.toLowerCase()).digest("hex")

const alreadyUsedRedeemError = error => {
  const code = String(error?.code ?? "").toUpperCase()
  const message = String(error?.message ?? "")
  return (
    [400, 409].includes(error?.status) &&
    (/USED|REDEEMED|ALREADY/.test(code) || /已使用|已被使用|已兑换|无效或已使用|already\s+(?:used|redeemed)/i.test(message))
  )
}

async function load(file) {
  try {
    const state = JSON.parse(await readFile(file, "utf8"))
    if (
      state?.version !== 1 ||
      !Number.isSafeInteger(state.until) ||
      state.until <= 0 ||
      !["pending_bot", "pending_redeem", "claimed", "already", "bot_timeout", "failed", "limited"].includes(state.result)
    ) {
      throw new Error()
    }
    return state
  } catch (error) {
    if (error.code === "ENOENT") return undefined
    throw new Error("Telegram 签到记录不可读")
  }
}

async function store(file, state) {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    const handle = await open(temp, "wx", 0o600)
    try {
      await handle.writeFile(JSON.stringify({ version: 1, ...state }))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, file)
  } finally {
    await unlink(temp).catch(() => {})
  }
}

function held(state, now) {
  if (!state || state.until <= now) return undefined
  if (state.result === "pending_redeem" || state.result === "bot_timeout" || state.result === "failed") return undefined
  if (state.result === "claimed" || state.result === "already") {
    return {
      outcome: "done",
      until: state.until,
      ...(Number.isSafeInteger(state.streak) ? { streak: state.streak } : {}),
      message: `今日已签到并完成兑换${Number.isSafeInteger(state.streak) ? ` · 连续 ${state.streak} 天` : ""}`,
    }
  }
  if (state.result === "limited") return { outcome: "inactive", until: state.until, message: "Telegram 限流，等待下次签到" }
  return { outcome: "failed", until: state.until, message: "上一轮签到状态未确认，今日不会重复点击" }
}

const isBotTimeoutError = error =>
  error?.errorMessage === "BOT_RESPONSE_TIMEOUT" ||
  error?.constructor?.name === "BotResponseTimeoutError" ||
  /BOT_RESPONSE_TIMEOUT/i.test(String(error?.message ?? ""))

function findMenu(rows) {
  return rows
    .map(row => row.incoming)
    .filter(Boolean)
    .sort((a, b) => b.id - a.id)
    .find(item => item.buttons.filter(matchesCheckinButton).length === 1)
}

function findDayReply(rows, dayStartSec, minId = 0) {
  const incoming = rows
    .map(row => row.incoming)
    .filter(item => item && item.id > minId && Number.isSafeInteger(item.date) && item.date >= dayStartSec)
    .sort((a, b) => b.id - a.id)
  let fallbackAlready
  for (const item of incoming) {
    const parsed = parseBotReply(item.text)
    if (!parsed) continue
    if (parsed.kind === "claimed") return { messageId: item.id, ...parsed }
    if (parsed.kind === "already") fallbackAlready ??= { messageId: item.id, ...parsed }
  }
  return fallbackAlready
}

function findTodayGiftCodes(rows, dayStartSec) {
  const seen = new Set()
  const codes = []
  for (const row of rows) {
    const item = row.incoming
    if (!item || !Number.isSafeInteger(item.date) || item.date < dayStartSec) continue
    const parsed = parseBotReply(item.text)
    if (parsed?.kind === "gift" && !seen.has(parsed.code)) {
      seen.add(parsed.code)
      codes.push(parsed.code)
    }
  }
  return codes
}

async function historyMatchesCode(fetchHistory, code) {
  if (typeof fetchHistory !== "function" || !CODE_HEX.test(code)) return undefined
  try {
    const items = await fetchHistory()
    const normalized = code.toLowerCase()
    const matched = items.find(
      item => typeof item?.code === "string" && item.code.toLowerCase() === normalized,
    )
    if (!matched) return undefined
    const value = Number(matched.value)
    return { credit: Number.isFinite(value) && value >= 0 ? value : undefined }
  } catch {
    return undefined
  }
}

export function telegramCheckin(
  directory,
  { connect = telegramTransport, now = Date.now, timeoutMs = 45_000, pollMs = 1_500, maxAttempts = 2 } = {},
) {
  const root = directory && join(directory, "iosiosai-telegram-checkin")
  const active = new Map()

  function fileOf(credentials, accountScope = "") {
    if (!root || !/^[1-9]\d{0,15}$/.test(credentials?.userId)) {
      throw new Error("Telegram 签到账号或本地状态目录未准备好")
    }
    const key = createHash("sha256").update(JSON.stringify([credentials.userId, accountScope])).digest("hex")
    return join(root, `${key}.json`)
  }

  async function redeemBonusGifts(codes, redeem, redeemHistory, signal) {
    let bonusCredit = 0
    for (const giftCode of codes) {
      const exists = await historyMatchesCode(() => redeemHistory?.(signal), giftCode)
      if (exists) continue
      try {
        const receipt = await redeem(giftCode, signal)
        if (Number.isFinite(receipt?.credit) && receipt.credit > 0) bonusCredit += receipt.credit
      } catch {
        // Ignore already-used or invalid bonus gift codes
      }
    }
    return bonusCredit
  }

  async function redeemCode({ code, points, streak, until, file, redeem, redeemHistory, bonusCodes = [], signal }) {
    const hash = codeHashOf(code)
    const bonusCredit = bonusCodes.length ? await redeemBonusGifts(bonusCodes, redeem, redeemHistory, signal) : 0

    if (typeof redeemHistory === "function") {
      const existing = await historyMatchesCode(() => redeemHistory(signal), code)
      if (existing) {
        await store(file, { until, result: "already", codeHash: hash, ...(streak ? { streak } : {}) }).catch(() => {})
        if (bonusCredit > 0) {
          return {
            outcome: "claimed",
            credit: Number(bonusCredit.toFixed(4)),
            until,
            ...(streak ? { streak } : {}),
            message: `今日签到码已入账，另自动兑换礼包 +$${bonusCredit.toFixed(2)}${streak ? `，连续 ${streak} 天` : ""}`,
          }
        }
        return {
          outcome: "done",
          until,
          ...(streak ? { streak } : {}),
          message: `今日已在 @iosiosai_bot 签到且兑换码已入账${streak ? `，连续 ${streak} 天` : ""}`,
        }
      }
    }
    await store(file, {
      until,
      result: "pending_redeem",
      codeHash: hash,
      ...(Number.isFinite(points) ? { points } : {}),
      ...(streak ? { streak } : {}),
    })
    try {
      const receipt = await redeem(code, signal)
      const totalCredit = Number((receipt.credit + bonusCredit).toFixed(4))
      await store(file, {
        until,
        result: "claimed",
        codeHash: hash,
        credit: totalCredit,
        ...(streak ? { streak } : {}),
      }).catch(() => {})
      return {
        outcome: "claimed",
        credit: totalCredit,
        until,
        ...(streak ? { streak } : {}),
        message: `@iosiosai_bot 签到并兑换成功，到账 $${totalCredit.toFixed(2)}${streak ? `，连续 ${streak} 天` : ""}`,
      }
    } catch (error) {
      if (alreadyUsedRedeemError(error)) {
        await store(file, { until, result: "already", codeHash: hash, ...(streak ? { streak } : {}) }).catch(() => {})
        return {
          outcome: bonusCredit > 0 ? "claimed" : "done",
          ...(bonusCredit > 0 ? { credit: Number(bonusCredit.toFixed(4)) } : {}),
          until,
          ...(streak ? { streak } : {}),
          message: `今日已签到（签到码已使用${bonusCredit > 0 ? `，礼包 +$${bonusCredit.toFixed(2)}` : ""}）${streak ? `，连续 ${streak} 天` : ""}`,
        }
      }
      const verified = await historyMatchesCode(() => redeemHistory?.(signal), code)
      if (verified && verified.credit !== undefined) {
        const totalCredit = Number((verified.credit + bonusCredit).toFixed(4))
        await store(file, {
          until,
          result: "claimed",
          codeHash: hash,
          credit: totalCredit,
          ...(streak ? { streak } : {}),
        }).catch(() => {})
        return {
          outcome: "claimed",
          credit: totalCredit,
          until,
          ...(streak ? { streak } : {}),
          message: `@iosiosai_bot 签到并兑换成功，到账 $${totalCredit.toFixed(2)}${streak ? `，连续 ${streak} 天` : ""}`,
        }
      }
      return {
        outcome: "failed",
        until: now() + RETRY,
        ...(streak ? { streak } : {}),
        message: `已获取 @iosiosai_bot 签到兑换码，但网站兑换失败：${error?.message ?? "请稍后重试"}`,
      }
    }
  }

  async function run(credentials, { accountScope = "", redeem, redeemHistory } = {}, file) {
    if (typeof redeem !== "function") throw new Error("缺少 IOSIOSAI 网站兑换函数")
    let connection, lock, prepared
    const lockPath = `${file}.lock`
    const signal = AbortSignal.timeout(timeoutMs)
    try {
      const currentNow = now()
      const previousState = await load(file)
      const previous = held(previousState, currentNow)
      if (previous) return previous

      await mkdir(root, { recursive: true })
      try { lock = await open(lockPath, "wx", 0o600) }
      catch (error) {
        if (error.code === "EEXIST") return { outcome: "inactive", until: now() + RETRY, message: "Telegram 签到任务正在运行或上次未正常结束" }
        throw error
      }

      const reloaded = await load(file)
      const current = held(reloaded, now())
      if (current) return current

      connection = await connect(credentials, signal)
      if (connection.userId !== credentials.userId) {
        const day = shanghaiDay(now())
        return { outcome: "failed", until: day.resetsAt, message: "Telegram 会话所属账号已改变" }
      }

      const serverSec = await connection.serverTime()
      if (!Number.isSafeInteger(serverSec) || serverSec <= 0) throw new Error("无法读取 Telegram 服务端时间")
      const day = shanghaiDay(serverSec * 1000)
      const dayStartSec = Math.floor(day.start / 1000)
      const until = day.resetsAt

      let history = await connection.history()
      // 1. Check if today's claim code is already in @iosiosai_bot chat history (e.g. pending_redeem recovery or manual click)
      const existingToday = findDayReply(history, dayStartSec, 0)
      if (existingToday?.kind === "claimed") {
        return await redeemCode({
          code: existingToday.code,
          points: existingToday.points,
          streak: existingToday.streak,
          until,
          file,
          redeem,
          redeemHistory,
          bonusCodes: findTodayGiftCodes(history, dayStartSec),
          signal,
        })
      }
      if (existingToday?.kind === "already") {
        await store(file, { until, result: "already", ...(existingToday.streak ? { streak: existingToday.streak } : {}) }).catch(() => {})
        return {
          outcome: "done",
          until,
          ...(existingToday.streak ? { streak: existingToday.streak } : {}),
          message: `今日已在 @iosiosai_bot 签到${existingToday.streak ? `，连续 ${existingToday.streak} 天` : ""}`,
        }
      }

      // 2. Locate inline `✅ 每日签到` menu; if missing, try `/start invite` (opens full menu via @iosiosa welcome flow) then `/start`
      const stepSliceMs = Math.max(400, Math.min(8_000, Math.floor(timeoutMs * 0.25)))
      let menu = findMenu(history)
      if (!menu && typeof connection.sendStart === "function") {
        for (const startArg of ["invite", ""]) {
          const beforeStart = Math.max(0, ...history.map(row => row.id))
          await connection.sendStart(startArg)
          const waitMenuDeadline = Date.now() + stepSliceMs
          while (!menu && Date.now() < waitMenuDeadline) {
            await wait(pollMs, undefined, { signal })
            history = await connection.history()
            const freshClaim = findDayReply(history, dayStartSec, beforeStart)
            if (freshClaim?.kind === "claimed") {
              return await redeemCode({
                code: freshClaim.code,
                points: freshClaim.points,
                streak: freshClaim.streak,
                until,
                file,
                redeem,
                redeemHistory,
                bonusCodes: findTodayGiftCodes(history, dayStartSec),
                signal,
              })
            }
            menu = findMenu(history)
          }
          if (menu) break
        }
      }

      // 3. Fallback if bot was updated to `ai-bot` without inline menu: send `/checkin` once and observe reply
      if (!menu && typeof connection.sendCheckinCommand === "function") {
        const beforeCmd = Math.max(0, ...history.map(row => row.id))
        await store(file, { until, result: "pending_bot" })
        prepared = until
        await connection.sendCheckinCommand()
        const cmdDeadline = Date.now() + Math.max(500, Math.min(10_000, Math.floor(timeoutMs * 0.35)))
        let cmdReply
        while (!cmdReply && Date.now() < cmdDeadline && !signal.aborted) {
          await wait(pollMs, undefined, { signal })
          history = await connection.history()
          cmdReply = findDayReply(history, dayStartSec, beforeCmd)
          menu ??= findMenu(history)
        }
        if (cmdReply?.kind === "claimed") {
          return await redeemCode({
            code: cmdReply.code,
            points: cmdReply.points,
            streak: cmdReply.streak,
            until,
            file,
            redeem,
            redeemHistory,
            bonusCodes: findTodayGiftCodes(history, dayStartSec),
            signal,
          })
        }
        if (cmdReply?.kind === "already") {
          await store(file, { until, result: "already", ...(cmdReply.streak ? { streak: cmdReply.streak } : {}) }).catch(() => {})
          return {
            outcome: "done",
            until,
            ...(cmdReply.streak ? { streak: cmdReply.streak } : {}),
            message: `今日已在 @iosiosai_bot 签到${cmdReply.streak ? `，连续 ${cmdReply.streak} 天` : ""}`,
          }
        }
      }

      const floor = Math.max(0, ...history.map(row => row.id))
      if (!Number.isSafeInteger(floor) || !menu) {
        return {
          outcome: "ineligible",
          until: now() + RETRY,
          message: "请先加入 @iosiosa 群组并在 Telegram 私聊 @iosiosai_bot 打开「✅ 每日签到」菜单",
        }
      }

      const hardDeadline = Date.now() + timeoutMs
      const remainingMs = () => hardDeadline - Date.now()

      signal.throwIfAborted()
      if (!prepared) {
        await store(file, { until, result: "pending_bot" })
        prepared = until
      }
      signal.throwIfAborted()

      let confirmed
      let callbackTimedOut = false
      let unrecognizedToast = ""
      const totalAttempts = Math.max(1, maxAttempts)

      for (let attempt = 1; attempt <= totalAttempts && !confirmed && !signal.aborted; attempt++) {
        if (attempt > 1) {
          const latestRows = await connection.history()
          confirmed = findDayReply(latestRows, dayStartSec, 0)
          if (confirmed) break
          menu = findMenu(latestRows) ?? menu
          if (remainingMs() <= pollMs * 2) break
        }

        let callbackToast
        callbackTimedOut = false
        try {
          callbackToast = await connection.click(menu.id)
        } catch (error) {
          if (!isBotTimeoutError(error)) throw error
          callbackTimedOut = true
        }

        confirmed = parseBotReply(callbackToast)
        const rawToast = typeof callbackToast === "string" ? callbackToast.trim() : ""
        if (!confirmed && rawToast) unrecognizedToast = sanitizeBotNotice(rawToast)

        const reserveRatio = attempt < totalAttempts ? 0.45 : 1
        const budgetSlice = attempt < totalAttempts
          ? Math.floor(remainingMs() * reserveRatio)
          : Math.max(0, remainingMs() - Math.min(pollMs, 250))
        const capMs = unrecognizedToast ? 3_000 : callbackTimedOut ? 5_000 : 12_000
        const waitDeadline = Date.now() + Math.max(0, Math.min(capMs, budgetSlice))

        try {
          while (!confirmed && Date.now() < waitDeadline && !signal.aborted) {
            const rows = await connection.history()
            confirmed = findDayReply(rows, dayStartSec, 0)
            if (!confirmed && typeof connection.edited === "function") {
              const edited = await connection.edited(menu.id)
              if (edited?.id === menu.id && edited.text !== menu.text && Number.isSafeInteger(edited.editedAt) && edited.editedAt >= serverSec) {
                confirmed = parseBotReply(edited.text)
              }
            }
            if (!confirmed && Date.now() < waitDeadline) await wait(pollMs, undefined, { signal })
          }
        } catch (pollError) {
          if (!callbackTimedOut && pollError?.name !== "AbortError") throw pollError
        }

        if (unrecognizedToast && !confirmed) break
      }

      if (!confirmed) {
        const retryAt = now() + RETRY
        await store(file, { until: retryAt, result: "bot_timeout" }).catch(() => {})
        return {
          outcome: "failed",
          until: retryAt,
          message: unrecognizedToast
            ? `@iosiosai_bot 返回提示：${unrecognizedToast}`
            : callbackTimedOut
              ? "@iosiosai_bot 机器人当前无响应（BOT_RESPONSE_TIMEOUT），请稍后重试"
              : "@iosiosai_bot 签到未在超时前收到机器人回复，请稍后重试",
        }
      }

      if (confirmed.kind === "already") {
        await store(file, { until, result: "already", ...(confirmed.streak ? { streak: confirmed.streak } : {}) }).catch(() => {})
        return {
          outcome: "done",
          until,
          ...(confirmed.streak ? { streak: confirmed.streak } : {}),
          message: `今日已在 @iosiosai_bot 签到${confirmed.streak ? `，连续 ${confirmed.streak} 天` : ""}`,
        }
      }

      const finalHistory = await connection.history().catch(() => history)
      return await redeemCode({
        code: confirmed.code,
        points: confirmed.points,
        streak: confirmed.streak,
        until,
        file,
        redeem,
        redeemHistory,
        bonusCodes: findTodayGiftCodes(finalHistory, dayStartSec),
        signal,
      })
    } catch (error) {
      const seconds = error?.seconds
      if (/^(?:FloodWaitError|FloodPremiumWaitError)$/.test(error?.constructor?.name) && Number.isSafeInteger(seconds) && seconds > 0) {
        const until = Math.max(prepared ?? 0, now() + Math.min(seconds * 1000, 6 * DAY))
        if (lock) await store(file, { until, result: "limited" }).catch(() => {})
        return { outcome: "inactive", until, message: "Telegram 限流，等待下次签到" }
      }
      if (prepared) {
        await store(file, { until: prepared, result: "failed" }).catch(() => {})
        return { outcome: "failed", until: prepared, message: "签到结果未确认，今日不会重复点击" }
      }
      return { outcome: "failed", until: now() + RETRY, message: "Telegram 签到暂不可用，请检查会话、连接和本地状态" }
    } finally {
      try { await connection?.close() } catch {}
      try { await lock?.close() } catch {}
      if (lock) await unlink(lockPath).catch(() => {})
    }
  }

  return {
    async status(credentials, accountScope = "") {
      if (!root) return { message: "本地状态目录未准备好" }
      const state = await load(fileOf(credentials, accountScope))
      if (!state) return { message: "等待今日 @iosiosai_bot 签到兑换" }
      if (state.until <= now()) return { message: "今日待签到" }
      if (state.result === "claimed" || state.result === "already") {
        const bonus = Number.isFinite(state.credit) && state.credit > 0 ? ` (+$${state.credit.toFixed(2)})` : ""
        return {
          message: `今日已签到兑换${bonus}${state.streak ? ` · 连签 ${state.streak} 天` : ""}`,
          resetsAt: state.until,
        }
      }
      if (state.result === "pending_redeem") return { message: "已领兑换码，等待重新兑换到账", until: state.until }
      if (state.result === "bot_timeout") return { message: "@iosiosai_bot 响应超时，稍后自动重试", until: state.until }
      if (state.result === "limited") return { message: "Telegram 限流中", until: state.until }
      return { message: "上次签到未确认，等待重试", until: state.until }
    },
    run(credentials, options = {}) {
      const file = fileOf(credentials, options.accountScope)
      if (active.has(file)) return active.get(file)
      const promise = run(credentials, options, file).finally(() => active.delete(file))
      active.set(file, promise)
      return promise
    },
  }
}
