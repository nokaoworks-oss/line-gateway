import { describe, it, expect, afterAll } from "vitest";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { sign } from "./signature";

/**
 * Webhook のルート自体。
 *
 * ここは **唯一の関門** なので、関門としての振る舞いを直接確かめる。
 *  - 署名が合わなければ中に入れない
 *  - 署名が合えば、何があっても 2xx を返す（2xx 以外は LINE が再送し、
 *    すでに記録した申請の続きがもう一度流れる）
 *  - 同じイベントが 2 回届いたら 2 回目は処理しない
 */

const dir = path.join(os.tmpdir(), `line-gateway-hook-${Date.now()}`);
process.env.DATA_DIR = dir;
process.env.LINE_CHANNEL_SECRET = "test-channel-secret";
// 送信の資格情報は置かない。置くと本物の LINE に要求が飛ぶ
delete process.env.LINE_CHANNEL_ACCESS_TOKEN;

const { POST } = await import("@/app/api/line/webhook/route");
const { markSeen } = await import("./store");

afterAll(async () => {
  const { closeStore } = await import("./store");
  closeStore();
  await fs.rm(dir, { recursive: true, force: true });
});

const body = (eventId: string) =>
  JSON.stringify({
    destination: "U0",
    events: [
      {
        type: "message",
        mode: "active",
        timestamp: 1,
        webhookEventId: eventId,
        deliveryContext: { isRedelivery: false },
        source: { type: "user", userId: "U1" },
        replyToken: "rt",
        message: { id: "m1", type: "text", text: "こんにちは" },
      },
    ],
  });

const req = (raw: string, signature: string | null) =>
  new Request("http://localhost/api/line/webhook", {
    method: "POST",
    headers: signature ? { "x-line-signature": signature } : {},
    body: raw,
  });

describe("POST /api/line/webhook", () => {
  it("署名が無ければ 403", async () => {
    const res = await POST(req(body("ev-a"), null));
    expect(res.status).toBe(403);
  });

  it("署名が違えば 403", async () => {
    const raw = body("ev-b");
    const res = await POST(req(raw, sign(raw, "別のシークレット")));
    expect(res.status).toBe(403);
  });

  it("本体を 1 文字でも変えたら 403（生の本体で検証している）", async () => {
    const raw = body("ev-c");
    const res = await POST(req(`${raw} `, sign(raw, "test-channel-secret")));
    expect(res.status).toBe(403);
  });

  it("署名が合えば 200", async () => {
    const raw = body("ev-d");
    const res = await POST(req(raw, sign(raw, "test-channel-secret")));
    expect(res.status).toBe(200);
  });

  it("処理したイベントには印が付く（2 回目は処理しない）", async () => {
    const raw = body("ev-e");
    expect((await POST(req(raw, sign(raw, "test-channel-secret")))).status).toBe(200);
    // ルートが印を付けたので、もう「初めて」ではない
    expect(await markSeen("ev-e")).toBe(false);
  });

  it("読めない本体でも 200（署名は合っているので再送させない）", async () => {
    const raw = "{壊れた";
    const res = await POST(req(raw, sign(raw, "test-channel-secret")));
    expect(res.status).toBe(200);
  });

  it("知らない種類のイベントでも 200", async () => {
    const raw = JSON.stringify({
      events: [{ type: "videoPlayComplete", mode: "active", webhookEventId: "ev-f" }],
    });
    const res = await POST(req(raw, sign(raw, "test-channel-secret")));
    expect(res.status).toBe(200);
  });

  it("空の本体でも 200", async () => {
    const raw = JSON.stringify({ destination: "U0", events: [] });
    const res = await POST(req(raw, sign(raw, "test-channel-secret")));
    expect(res.status).toBe(200);
  });
});
