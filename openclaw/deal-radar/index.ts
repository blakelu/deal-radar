import { timingSafeEqual } from "node:crypto";
import type { ServerResponse } from "node:http";
import { buildJsonPluginConfigSchema, definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { readJsonBodyWithLimit } from "openclaw/plugin-sdk/webhook-request-guards";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const CHANNEL = "openclaw-weixin";
const PUSH_PATH = "/plugins/deal-radar/push";
const MAX_TEXT_LENGTH = 4000; // 官方微信渠道的单条文本上限。

function replyJson(res: ServerResponse, status: number, payload: { ok: boolean; error?: string }) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(payload));
  return true;
}

export default definePluginEntry({
  id: manifest.id,
  name: manifest.name,
  description: manifest.description,
  configSchema: () => buildJsonPluginConfigSchema(manifest.configSchema, { cacheKey: manifest.id, uiHints: manifest.uiHints }),
  register(api) {
    if (api.registrationMode !== "full") return;
    const config = api.pluginConfig;
    const baseUrl = typeof config?.baseUrl === "string" ? URL.parse(config.baseUrl.trim()) : null;
    const token = typeof config?.bridgeToken === "string" ? config.bridgeToken.trim() : "";
    const recipient = typeof config?.recipient === "string" ? config.recipient.trim() : "";
    const accountId = typeof config?.accountId === "string" ? config.accountId.trim() || undefined : undefined;
    if (!baseUrl || !["http:", "https:"].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password
      || baseUrl.search || baseUrl.hash || !/^[A-Za-z0-9_-]{32,}$/.test(token) || !/^\S+@im\.wechat$/.test(recipient)) {
      api.logger.warn("Deal Radar bridge 未配置：请检查 baseUrl、bridgeToken 和 recipient。");
      return;
    }

    const authorization = `Bearer ${token}`;
    const expected = Buffer.from(authorization);
    baseUrl.pathname = `${baseUrl.pathname.replace(/\/+$/, "")}/`;
    const commandUrl = new URL("clawbot/command", baseUrl);

    api.on("before_dispatch", (event, ctx) => {
      if ((ctx.channelId ?? event.channel) !== CHANNEL || (accountId && ctx.accountId !== accountId)) return;
      // 官方微信渠道的私聊有时只提供会话 ID，即对端的微信用户 ID。
      const sender = ctx.senderId || event.senderId || (event.isGroup === false ? ctx.conversationId : undefined);
      if (sender !== recipient) return;
      const text = event.content?.trim() || event.body?.trim() || "";
      if (text.startsWith("/")) return;
      return { handled: true };
    });

    api.registerCommand({
      name: "deals",
      description: "查询、搜索、排行或刷新每日优惠情报",
      channels: [CHANNEL],
      acceptsArgs: true,
      requireAuth: true,
      async handler(ctx) {
        const sender = ctx.from ?? ctx.senderId;
        if (!ctx.isAuthorizedSender || (ctx.channelId ?? ctx.channel) !== CHANNEL
          || sender !== recipient || (accountId && ctx.accountId !== accountId)) {
          return { text: "此微信账号未获授权使用 Deal Radar。" };
        }
        const args = ctx.args?.trim() ?? "";
        if (args.length > 500) return { text: "指令太长，请缩短后再试。" };
        try {
          const response = await fetch(commandUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: authorization },
            body: JSON.stringify({ args }),
            redirect: "error",
            signal: AbortSignal.timeout(180_000),
          });
          if (!response.ok) {
            api.logger.warn(`Deal Radar 指令请求失败（HTTP ${response.status}）`);
            return { text: "Deal Radar 未能执行指令，请检查服务和桥接配置。" };
          }
          const data = await response.json() as { text?: unknown } | null;
          if (typeof data?.text === "string" && data.text) return { text: data.text };
        } catch {
          api.logger.warn("Deal Radar 指令请求失败或超时。");
        }
        return { text: "暂时无法取得 Deal Radar 的回复，请稍后再试。" };
      },
    });

    api.registerHttpRoute({
      path: PUSH_PATH,
      auth: "plugin",
      match: "exact",
      async handler(req, res) {
        if (req.method !== "POST") {
          res.setHeader("Allow", "POST");
          return replyJson(res, 405, { ok: false, error: "method not allowed" });
        }
        const received = Buffer.from(req.headers.authorization ?? "");
        if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
          return replyJson(res, 401, { ok: false, error: "unauthorized" });
        }
        const body = await readJsonBodyWithLimit(req, { maxBytes: 16_384, timeoutMs: 3000, destroyOnLimit: false });
        if (!body.ok) {
          return replyJson(res, body.code === "PAYLOAD_TOO_LARGE" ? 413 : 400, { ok: false, error: "invalid body" });
        }
        const { text } = (body.value ?? {}) as { text?: unknown };
        if (typeof text !== "string" || !text.trim() || text.length > MAX_TEXT_LENGTH) {
          return replyJson(res, 400, { ok: false, error: "invalid text" });
        }

        try {
          const outbound = await api.runtime.channel.outbound.loadAdapter(CHANNEL);
          if (!outbound?.sendText) return replyJson(res, 503, { ok: false, error: "Weixin channel unavailable" });
          const result = await outbound.sendText({ cfg: api.config, to: recipient, accountId, text });
          if (result.messageId) return replyJson(res, 200, { ok: true });
        } catch {
          api.logger.warn("Deal Radar 推送失败，请检查 openclaw-weixin 渠道日志和微信会话状态。");
        }
        return replyJson(res, 502, { ok: false, error: "Weixin delivery failed" });
      },
    });
  },
});
