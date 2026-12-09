import type { Ctx } from "@hatch/space-sdk";
import { inArray } from "drizzle-orm";
import * as schema from "./schema";

export const CLAWBOT_URL_SETTING = "clawbot_push_url";
export const CLAWBOT_TOKEN_SETTING = "clawbot_bridge_token";

export async function readClawBotPushConfig(ctx: Ctx) {
  const rows = await ctx.db<typeof schema>().select().from(schema.appSettings)
    .where(inArray(schema.appSettings.key, [CLAWBOT_URL_SETTING, CLAWBOT_TOKEN_SETTING]));
  const settings = new Map(rows.map(({ key, value }) => [key, value.trim()]));
  const url = settings.get(CLAWBOT_URL_SETTING);
  const token = settings.get(CLAWBOT_TOKEN_SETTING);
  return url && token ? { url, token } : null;
}

export async function sendClawBotPush(config: { url: string; token: string }, text: string) {
  try {
    const res = await fetch(config.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
      body: JSON.stringify({ text }),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return { ok: false, message: `ClawBot 推送失败（HTTP ${res.status}）` };
    const payload = (await res.json()) as { ok?: boolean } | null;
    return payload?.ok === true
      ? { ok: true, message: "ClawBot 推送成功" }
      : { ok: false, message: "ClawBot 未确认发送" };
  } catch {
    return { ok: false, message: "无法连接 ClawBot 推送服务，或请求已超时" };
  }
}
