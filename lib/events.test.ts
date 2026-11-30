import { describe, it, expect } from "vitest";
import { readEvents } from "./events";

/**
 * Webhook の読み取り。
 *
 * 守りたいのは「知らない形が来ても 2xx を返せる」こと。
 * LINE は 2xx 以外を受けると同じ本体を再送するので、
 * 知らないイベントが一つ混ざるだけで中の既知イベントが何度も処理される。
 */

const base = {
  type: "message",
  mode: "active",
  timestamp: 1,
  webhookEventId: "ev1",
  deliveryContext: { isRedelivery: false },
  source: { type: "user", userId: "U1" },
  replyToken: "rt1",
  message: { id: "m1", type: "text", text: "こんにちは" },
};

describe("readEvents", () => {
  it("テキストを読む", () => {
    const { events } = readEvents({ destination: "U0", events: [base] });
    expect(events).toEqual([
      { kind: "text", userId: "U1", replyToken: "rt1", text: "こんにちは", eventId: "ev1" },
    ]);
  });

  it("知らない種類は捨てるが、理由を残す", () => {
    const { events, skipped } = readEvents({
      events: [{ ...base, type: "videoPlayComplete" }, base],
    });
    expect(events).toHaveLength(1);
    expect(skipped[0].reason).toContain("videoPlayComplete");
  });

  it("本体の形が違っても例外を投げない", () => {
    expect(readEvents(null).events).toEqual([]);
    expect(readEvents({ events: "なにか" }).events).toEqual([]);
    expect(readEvents({ events: [1, "a", null] }).events).toEqual([]);
  });

  it("グループ・ルームのトークは扱わない", () => {
    const { events, skipped } = readEvents({
      events: [{ ...base, source: { type: "group", groupId: "G1", userId: "U1" } }],
    });
    expect(events).toEqual([]);
    expect(skipped[0].reason).toContain("1:1");
  });

  it("standby のときは応答しない", () => {
    const { events, skipped } = readEvents({ events: [{ ...base, mode: "standby" }] });
    expect(events).toEqual([]);
    expect(skipped[0].reason).toBe("mode=standby");
  });

  it("postback の日時選択を取り出す", () => {
    const { events } = readEvents({
      events: [
        {
          ...base,
          type: "postback",
          message: undefined,
          postback: { data: "k=answer&s=x&q=q1", params: { date: "2026-12-01" } },
        },
      ],
    });
    expect(events[0]).toEqual({
      kind: "postback",
      userId: "U1",
      replyToken: "rt1",
      data: "k=answer&s=x&q=q1",
      picked: "2026-12-01",
      eventId: "ev1",
    });
  });

  it("画像は id だけ取る（中身は後から取りに行く）", () => {
    const { events } = readEvents({
      events: [{ ...base, message: { id: "m9", type: "image" } }],
    });
    expect(events[0]).toMatchObject({ kind: "file", messageId: "m9" });
  });

  it("友だち追加・ブロックを読む", () => {
    const { events } = readEvents({
      events: [
        { ...base, type: "follow", message: undefined },
        { ...base, type: "unfollow", message: undefined, replyToken: undefined },
      ],
    });
    expect(events.map((e) => e.kind)).toEqual(["follow", "unfollow"]);
  });

  it("返信トークンが無いイベントは扱わない（unfollow を除く）", () => {
    const { events, skipped } = readEvents({ events: [{ ...base, replyToken: undefined }] });
    expect(events).toEqual([]);
    expect(skipped[0].reason).toBe("返信トークンが無い");
  });

  it("利用者 ID が無ければ扱わない", () => {
    const { events } = readEvents({ events: [{ ...base, source: { type: "user" } }] });
    expect(events).toEqual([]);
  });
});
