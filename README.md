# magpie-iosiosai

<p align="center">
  <img src="./assets/logo.png" width="96" height="96" alt="IOSIOSAI Logo" />
</p>

**IOSIOSAI（`https://api.duduplus.cv/`）** 的 Magpie / Agent2API 供应商插件（兼容 Bun 脚本插件运行时），支持网站全套登录方式、Telegram `@iosiosai_bot` 每日自动签到领码，并将兑换码自动在 `api.duduplus.cv` 核销为账户余额。

## 核心特性

1. **全场景登录与会话自动续期**
   - **邮箱密码 + Telegram 会话凭据（推荐）**：网站当前无需人机验证码即可直连 Sub2API 登录并在后台自动利用 `refresh_token` / 密码保活续期。
   - **邮箱密码 + Telegram 扫码 / 手机号验证码授权**：在本机环回网页直接扫码登录 Telegram（无需提前准备 `StringSession`）。
   - **浏览器网页登录 / 网页令牌登录 / 仅 API Key 登录**：全面兼容各类使用习惯，登录时自动拉取可用分组并按需补建分组密钥。

2. **Telegram `@iosiosai_bot` 每日自动签到 + 兑换码自动兑入网站余额**
   - 严格核验官方机器人身份（`@iosiosai_bot`，数字 ID `9206466789`）。
   - 自动检查当日聊天历史（若有未核销的当日签到码或 `🎁 新人礼包` 兑换码，无需重复点击即可直接补兑入账）。
   - 若尚未打开签到面板，自动发送 `/start invite` / `/start` 呼出 `✅ 每日签到` 按钮并点击 `checkin`（同时兼容 `/checkin` 指令兜底），解析 32 位十六进制兑换码后调用 `POST https://api.duduplus.cv/api/v1/redeem` 兑换成美元余额，并通过 `/api/v1/redeem/history` 做幂等防重校验。

3. **按模型家族原生协议路由与长会话历史封装**
   - `claude-*` 走 `@ai-sdk/anthropic`（`/v1/messages`），`gemini-*` 走 `@ai-sdk/google`（`/v1beta/models/<id>:streamGenerateContent`）；`gpt-*` / `codex-*` / `o1` / `o3` / `o4` 走 `@ai-sdk/openai`（`/v1/responses`）并支持 `session_turn_limit_exceeded` 自动历史归档重试；`deepseek-*` / `glm-*` / `kimi-*` / `minimax-*` / `qwen*` 等其他模型走 `@ai-sdk/openai-compatible`（`/v1/chat/completions`）。同时支持纳入 `openai`、`anthropic`、`gemini` 平台分组。
   - Agent2API 账号页 `余额` 列实时展示 **账户额度**、**今日消费** 与 **Telegram 签到** 状态，并提供 **「立即 @iosiosai_bot 签到兑换」** 快捷操作按钮。

## 在 Agent2API 中安装

- 常规来源（选择 **「按兼容脚本插件（Bun 运行时）」**）：
  ```text
  github:Hal-Wang17/magpie-iosiosai
  ```
- 若遇到「社区插件来源暂时限流」，可直接粘贴仓库最新 40 位 Commit SHA 链接进行安装。

## 本地测试

```bash
npm install
npm test
```

## License

MIT
