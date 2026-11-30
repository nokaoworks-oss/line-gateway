import { z } from "zod";

/**
 * LINE から届く Webhook の本体を読む。
 *
 * **寛容に読む**のが要点。LINE はイベント種類を増やし続けるので、
 * 知らない type が来たら 400 を返すのではなく「扱わないイベント」として黙って捨てる。
 * 400（2xx以外）を返すと LINE は再送するので、知らない種類が一つ混ざるだけで
 * 同じ本体が何度も届き、中の既知イベントを何度も処理してしまう。
 * だから **封筒だけ厳しく、中身は緩く** 読む。
 *
 * 取り出す値は「誰が」「何を言ったか」「どの返信枠で返せるか」の3つに絞る。
 * LINE の全フィールドを型にすると、向こうの追加に合わせて直し続けることになる。
 */

/** 送信元。グループ/ルームからも来るが、窓口は 1:1 だけを扱う。 */
const source = z.object({
  type: z.string(),
  userId: z.string().optional(),
  groupId: z.string().optional(),
  roomId: z.string().optional(),
});

/** 封筒。ここだけは形が決まっていないと、そもそも何も取り出せない。 */
export const webhookBody = z.object({
  destination: z.string().optional(),
  // 中身は unknown のまま受ける（知らない形で parse を失敗させない）
  events: z.array(z.unknown()).default([]),
});

const common = z.object({
  type: z.string(),
  // 再送の判定に使う唯一の鍵。LINE は「同じイベントが2回届くことがある」と明記しており、
  // 順序も保証しない。時刻や本文で重複を判定してはいけない
  webhookEventId: z.string().optional(),
  deliveryContext: z.object({ isRedelivery: z.boolean().default(false) }).optional(),
  timestamp: z.number().optional(),
  // 「イベント本体が有効かどうか」。standby の間は返信してはいけない
  mode: z.string().optional(),
  source: source.optional(),
  replyToken: z.string().optional(),
});

const textMessage = z.object({
  id: z.string().optional(),
  type: z.literal("text"),
  text: z.string(),
});

/** 画像・ファイルは「中身を後から取りに行く」ので id だけ押さえる。 */
const binaryMessage = z.object({
  id: z.string(),
  type: z.enum(["image", "file", "video", "audio"]),
  fileName: z.string().optional(),
});

/** 位置情報メッセージ。住所は端末が付けてくるので、こちらで引き直さない。 */
const locationMessage = z.object({
  id: z.string().optional(),
  type: z.literal("location"),
  title: z.string().optional(),
  address: z.string().optional(),
  latitude: z.number(),
  longitude: z.number(),
});

const postback = z.object({
  data: z.string(),
  params: z
    .object({
      date: z.string().optional(),
      time: z.string().optional(),
      datetime: z.string().optional(),
    })
    .optional(),
});

/**
 * 窓口が扱う形に直したイベント。
 *
 * `kind` は LINE の type そのままではなく **こちらの語彙**。
 * LINE 側の名前が変わっても、ここから先のコードは直さなくて済む。
 */
export type LineEvent =
  | { kind: "text"; userId: string; replyToken: string; text: string; eventId: string }
  | {
      kind: "file";
      userId: string;
      replyToken: string;
      messageId: string;
      fileName?: string;
      eventId: string;
    }
  | {
      kind: "postback";
      userId: string;
      replyToken: string;
      data: string;
      /** 日時選択の結果（date/time/datetime のどれか）。 */
      picked?: string;
      eventId: string;
    }
  | {
      kind: "location";
      userId: string;
      replyToken: string;
      latitude: number;
      longitude: number;
      address?: string;
      eventId: string;
    }
  | { kind: "follow"; userId: string; replyToken: string; eventId: string }
  | { kind: "unfollow"; userId: string; eventId: string };

/**
 * 封筒を開けて、扱えるイベントだけ取り出す。
 *
 * 捨てた理由を `skipped` に残す。黙って捨てると
 * 「送ったのに反応しない」を調べるとき手がかりが無くなる。
 */
export function readEvents(raw: unknown): {
  events: LineEvent[];
  skipped: { reason: string; eventId?: string }[];
} {
  const body = webhookBody.safeParse(raw);
  if (!body.success) return { events: [], skipped: [{ reason: "本体の形が違う" }] };

  const events: LineEvent[] = [];
  const skipped: { reason: string; eventId?: string }[] = [];

  for (const item of body.data.events) {
    const c = common.safeParse(item);
    if (!c.success) {
      skipped.push({ reason: "イベントの形が違う" });
      continue;
    }
    const e = c.data;
    const eventId = e.webhookEventId ?? "";
    // mode が active 以外（standby）のときは別のモジュールが応答を持っている。
    // ここで返信すると二重に返る
    if (e.mode !== undefined && e.mode !== "active") {
      skipped.push({ reason: `mode=${e.mode}`, eventId });
      continue;
    }
    const userId = e.source?.userId;
    if (!userId || e.source?.type !== "user") {
      // グループ/ルームは窓口の対象外。個人の手続きを他人が見える場所で進めさせない
      skipped.push({ reason: "1:1 のトークではない", eventId });
      continue;
    }

    if (e.type === "unfollow") {
      events.push({ kind: "unfollow", userId, eventId });
      continue;
    }
    // ここから下は返信が必要なので、返信トークンが無ければ扱えない
    if (!e.replyToken) {
      skipped.push({ reason: "返信トークンが無い", eventId });
      continue;
    }
    if (e.type === "follow") {
      events.push({ kind: "follow", userId, replyToken: e.replyToken, eventId });
      continue;
    }
    if (e.type === "message") {
      const msg = (item as { message?: unknown }).message;
      const t = textMessage.safeParse(msg);
      if (t.success) {
        events.push({
          kind: "text",
          userId,
          replyToken: e.replyToken,
          text: t.data.text,
          eventId,
        });
        continue;
      }
      const loc = locationMessage.safeParse(msg);
      if (loc.success) {
        events.push({
          kind: "location",
          userId,
          replyToken: e.replyToken,
          latitude: loc.data.latitude,
          longitude: loc.data.longitude,
          ...(loc.data.address ? { address: loc.data.address } : {}),
          eventId,
        });
        continue;
      }
      const b = binaryMessage.safeParse(msg);
      if (b.success) {
        events.push({
          kind: "file",
          userId,
          replyToken: e.replyToken,
          messageId: b.data.id,
          fileName: b.data.fileName,
          eventId,
        });
        continue;
      }
      skipped.push({ reason: "扱わないメッセージ種類", eventId });
      continue;
    }
    if (e.type === "postback") {
      const p = postback.safeParse((item as { postback?: unknown }).postback);
      if (!p.success) {
        skipped.push({ reason: "postback の形が違う", eventId });
        continue;
      }
      const pr = p.data.params;
      events.push({
        kind: "postback",
        userId,
        replyToken: e.replyToken,
        data: p.data.data,
        picked: pr?.datetime ?? pr?.date ?? pr?.time,
        eventId,
      });
      continue;
    }
    skipped.push({ reason: `扱わない種類: ${e.type}`, eventId });
  }
  return { events, skipped };
}
