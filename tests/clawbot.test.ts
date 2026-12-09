import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { Actions, runClawBotCommand } from "../server/src/actions";
import { makeCtx } from "../standalone/space-sdk/server";

const originalFetch = globalThis.fetch;
const pushUrl = "https://gateway.example/plugins/deal-radar/push";
const token = "fake-bridge-token-for-deal-radar-tests";
let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  for (const migration of readdirSync("drizzle").filter((name) => name.endsWith(".sql")).sort()) {
    db.exec(readFileSync(`drizzle/${migration}`, "utf8"));
  }
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  db.close();
});

function addDeal(title: string, link: string, favorite = false) {
  const now = Date.now();
  db.run(`INSERT INTO deals (title, link, source, category, published_at, first_seen_at, last_seen_at, favorite)
          VALUES (?, ?, 'V2EX 推广', '免费白嫖', ?, ?, ?, ?)`, [title, link, now, now, now, Number(favorite)]);
}

test("微信指令返回本地数据，不需要 AI，未填写的关键词不会执行宽泛查询", async () => {
  const ctx = makeCtx(db);
  addDeal("OpenRouter 限免模型", "https://www.v2ex.com/t/1", true);
  addDeal("免费游戏", "https://www.v2ex.com/t/2");
  expect(await runClawBotCommand(ctx, "")).toContain("/deals 最新");
  expect(await runClawBotCommand(ctx, "搜索")).toContain("请指定关键词");
  const search = await runClawBotCommand(ctx, "搜索 openrouter");
  expect(search).toContain("https://www.v2ex.com/t/1");
  expect(search).not.toContain("免费游戏");
  expect(await runClawBotCommand(ctx, "收藏")).not.toContain("免费游戏");
});

test("ClawBot 失败不会回退息知的发送记录；重试成功后两个渠道都不再发送", async () => {
  const ctx = makeCtx(db);
  for (const [key, value] of Object.entries({
    xizhi_key: "XZtest",
    clawbot_bridge_token: token,
    clawbot_push_url: pushUrl,
    push_quiet_hours: "off",
  })) db.run("INSERT INTO app_settings VALUES (?, ?)", [key, value]);
  addDeal("模型免费限免", "https://www.v2ex.com/t/1");

  let xizhiAttempts = 0;
  let clawBotAttempts = 0;
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (url === pushUrl) {
      clawBotAttempts++;
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${token}`);
      expect(JSON.parse(String(init?.body)).text).toContain("https://www.v2ex.com/t/1");
      return clawBotAttempts === 1 ? new Response(null, { status: 502 }) : Response.json({ ok: true });
    }
    if (url.startsWith("https://xizhi.qqoq.net/")) {
      xizhiAttempts++;
      return Response.json({ code: 200 });
    }
    return new Response("<rss><channel></channel></rss>");
  }, { preconnect: originalFetch.preconnect });

  const status = await Actions.getSettings.handler(ctx, {});
  expect(status.clawBotPushConfigured).toBe(true);
  expect(JSON.stringify(status)).not.toContain(token);

  const readTimestamps = () => db.query("SELECT pushed_at, clawbot_pushed_at FROM deals").get();
  await Actions.refreshDeals.handler(ctx, {});
  expect(readTimestamps()).toEqual({ pushed_at: expect.any(Number), clawbot_pushed_at: null });
  await Actions.refreshDeals.handler(ctx, {});
  expect(readTimestamps()).toEqual({ pushed_at: expect.any(Number), clawbot_pushed_at: expect.any(Number) });
  await Actions.refreshDeals.handler(ctx, {});
  expect([xizhiAttempts, clawBotAttempts]).toEqual([1, 2]);
});
