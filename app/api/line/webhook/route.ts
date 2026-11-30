import { NextResponse } from "next/server";
import { verifySignature, SIGNATURE_HEADER } from "@/lib/signature";
import { channelSecret, reply } from "@/lib/client";
import { readEvents, type LineEvent } from "@/lib/events";
import { markSeen } from "@/lib/store";
import { handle } from "@/lib/handle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * LINE からの Webhook。
 *
 * **このルートだけは `withValidation` を通さない。**
 * 相手はログインした利用者ではなく LINE プラットフォームなので、
 * セッションもプランも無い。その代わりの関門が署名検証で、
 * 検証に通らない要求はここで 403 にして中へ入れない。
 * 中へ入れる判断をここ以外に足さないこと（関門を 2 つにすると、
 * どちらが効いているのか誰も言えなくなる）。
 *
 * 応答の方針:
 *  - 署名が合わなければ 403（＝こちらの窓口ではない相手なので再送も不要）
 *  - 署名が合えば **何があっても 200**。2xx 以外を返すと LINE が同じ本体を再送し、
 *    すでに記録した申請の続きがもう一度流れる。処理の失敗はこちらのログに残す
 *  - 返信は 1 イベントずつ。1 回の本体に複数のイベントが入ってくる
 */

/**
 * どの作業空間のデータを触るかは **この窓口の設置単位で固定**（環境変数）。
 *
 * LINE チャネルは 1 つの自治体のものなので、1 つのこのサービス＝1 つの自治体。
 * 要求の中身（destination など）から決めてはいけない ――
 * それは相手が名乗った値で、どのデータを触るかの判断材料にはできない。
 * 実際の指定は基盤側（`FDEMOC_SERVICE_TENANT`）にあり、こちらは合言葉しか持たない。
 */

export async function POST(req: Request) {
  const started = Date.now();
  // 署名は **生の本体**に対して計算されている。req.json() で読んで書き戻すと
  // 空白や並びが変わって一致しなくなるので、必ず text() で読む
  const raw = await req.text();
  const secret = channelSecret();
  if (!verifySignature(raw, req.headers.get(SIGNATURE_HEADER), secret)) {
    return NextResponse.json({ error: "invalid signature" }, { status: 403 });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 署名は合っているのに読めない＝こちらの想定外。再送させる意味はない
    return NextResponse.json({ ok: true });
  }

  const { events, skipped } = readEvents(parsed);
  for (const s of skipped) console.info(`[line] 扱わないイベント: ${s.reason}`);

  // 1 回の本体に複数のイベントが入る。**順番に処理しない** ――
  // 応答トークンは「Webhook を受信してから 1 分以内・1 回だけ」使えるので、
  // 直列にすると後ろのイベントほど期限に近づき、最後の人には返事が出ない。
  // 公式ドキュメントも「イベントは非同期で処理すること」を勧めている。
  await Promise.all(events.map((event) => one(event, started)));

  return NextResponse.json({ ok: true });
}

/** 応答トークンの期限（1 分）に対する安全域。これを過ぎたら返信を試みない。 */
const REPLY_BUDGET_MS = 45_000;

async function one(event: LineEvent, started: number): Promise<void> {
  // 同じイベントが 2 回届くことがある（再送・重複配信）。
  // 先に印を付ける ―― 処理の後だと、処理中に再送が来て 2 件できる
  if (!(await markSeen(event.eventId))) {
    console.info(`[line] 重複: ${event.eventId}`);
    return;
  }
  try {
    const messages = await handle(event);
    if (messages.length === 0 || event.kind === "unfollow") return;
    const elapsed = Date.now() - started;
    if (elapsed > REPLY_BUDGET_MS) {
      // 期限切れのトークンで送ると 400 が返るだけ。処理は済んでいるので、
      // 返事が出せなかったことだけを残す（住民にはもう一度送ってもらう）
      console.error(`[line] 返信の期限超過: ${elapsed}ms ${event.kind} ${event.eventId}`);
      return;
    }
    const sent = await reply(event.replyToken, messages);
    if (!sent.ok) console.error(`[line] 返信できません: ${sent.status} ${sent.detail}`);
  } catch (e) {
    console.error(`[line] 処理に失敗: ${event.kind}`, e);
  }
}
