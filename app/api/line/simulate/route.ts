import { NextResponse } from "next/server";
import { z } from "zod";
import { handle } from "@/lib/handle";
import { getThread, clearThread } from "@/lib/store";
import { withValidation } from "@/lib/api";
import type { LineEvent } from "@/lib/events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 窓口の通しテスト（職員向け）。
 *
 * 画面のプレビューは純関数だけで動くので速いが、**書き込みを伴う部分は試せない**
 * （受付番号の採番、予約の枠の取り合い、回答の行が実際に増えること）。
 * ここは住民から来たのと同じイベントを `handle` に渡して、本物の経路を通す。
 *
 * 通すのは `handle` までで、LINE への送信はしない。返すべきメッセージをそのまま
 * 画面に返す ―― チャネルの資格情報が無くても試せることを優先した。
 * 署名検証・重複判定・返信の期限はこの経路には無いが、それらは
 * `lib/line/webhook.test.ts` が直接確かめている。
 *
 * **書き込みは本物**。どこに書くかは基盤（FDE_moc）側の接続先で決まるので、
 * 本番データを汚したくないときは基盤でブランチを切ってから試す。
 * 「テスト用の保存先」を別に作らないのは、試した結果が本番と同じ経路・同じ
 * 保存先に入ることにこそ意味があるため（別物に書くと、試した意味が薄れる）。
 */

/**
 * テストの利用者 ID。
 *
 * **わざと LINE の形式（U+16進32桁）から外す。** 外しておくと
 * `lib/line/broadcast.ts` の宛先の絞り込みが自動的に弾くので、
 * テストで作った回答が一斉送信の宛先に混ざらない。
 * 存在しない利用者 ID へ送るのは開発ガイドラインが禁じている。
 */
const testUserId = (session: string) => `TEST-${session}`;

const input = z.object({
  /** 画面ごとに違う値。別の職員が同時に試しても会話が混ざらない。 */
  session: z.string().regex(/^[A-Za-z0-9_-]{4,32}$/),
  event: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("text"), text: z.string().min(1).max(5000) }),
    z.object({
      kind: z.literal("postback"),
      data: z.string().min(1).max(300),
      /** 日時選択の結果（実機では params に入る）。 */
      picked: z.string().max(32).optional(),
    }),
    z.object({
      kind: z.literal("location"),
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      address: z.string().max(200).optional(),
    }),
    z.object({ kind: z.literal("follow") }),
    z.object({ kind: z.literal("file"), fileName: z.string().max(200).optional() }),
    /** 会話を捨てて最初から（実機の「ブロック」に相当）。 */
    z.object({ kind: z.literal("restart") }),
  ]),
});

export const POST = withValidation(input, async (data) => {
  const userId = testUserId(data.session);

  if (data.event.kind === "restart") {
    await clearThread(userId);
    return NextResponse.json({ messages: [], thread: null, userId });
  }

  const base = { userId, replyToken: "simulated", eventId: "" } as const;
  const event: LineEvent =
    data.event.kind === "text"
      ? { kind: "text", ...base, text: data.event.text }
      : data.event.kind === "postback"
        ? {
            kind: "postback",
            ...base,
            data: data.event.data,
            ...(data.event.picked ? { picked: data.event.picked } : {}),
          }
        : data.event.kind === "location"
          ? {
              kind: "location",
              ...base,
              latitude: data.event.latitude,
              longitude: data.event.longitude,
              ...(data.event.address ? { address: data.event.address } : {}),
            }
          : data.event.kind === "file"
            ? {
                kind: "file",
                ...base,
                messageId: `sim-${Date.now()}`,
                ...(data.event.fileName ? { fileName: data.event.fileName } : {}),
              }
            : { kind: "follow", ...base };

  const messages = await handle(event);
  // 返したメッセージだけでは「いま何が記録されているか」が分からないので、
  // 進行中の回答も返す。画面はこれを出して、提出前に中身を確かめられるようにする
  return NextResponse.json({ messages, thread: await getThread(userId), userId });
});
