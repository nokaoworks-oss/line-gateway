import type { LineMessage } from "@/lib/render";

/**
 * LINE へ送る側（server 専用）。
 *
 * チャネルの資格情報は **環境変数**に置く。defs に置かない ――
 * defs は作業空間の人が画面から編集できるので、置くと
 * 「窓口を名乗る相手」を利用者側で書き換えられてしまう
 * （`FDEMOC_ALLOWED_PLANS` を defs に置かないのと同じ理由）。
 */

const API = "https://api.line.me/v2/bot";
/** 向こうが詰まったときに、こちらの要求をいつまでも抱えないため。 */
const FETCH_MS = 10_000;
/** 1 回の要求に載せられるメッセージ数（LINE の上限）。 */
export const MESSAGES_MAX = 5;
/** multicast の宛先数（LINE の上限）。 */
export const MULTICAST_MAX = 500;

export class LineNotConfiguredError extends Error {
  constructor() {
    super("LINE チャネルの設定がありません（LINE_CHANNEL_ACCESS_TOKEN / LINE_CHANNEL_SECRET）");
    this.name = "LineNotConfiguredError";
  }
}

/** 署名検証に使うチャネルシークレット。無ければ空（＝すべて落とす）。 */
export function channelSecret(): string {
  return process.env.LINE_CHANNEL_SECRET ?? "";
}

function token(): string {
  const t = process.env.LINE_CHANNEL_ACCESS_TOKEN ?? "";
  if (!t) throw new LineNotConfiguredError();
  return t;
}

/**
 * 送信の結果。
 *
 * **`ok` は「LINE が受け付けた」であって「届いた」ではない。**
 * 仕様上、ブロック中・友だちでない・存在しない利用者 ID を宛先にしても 200 が返る
 * （実際には送られない）。だから記録の文言も「送信した」とは書かない。
 *
 * `alreadyAccepted` は同じ再送鍵のリクエストが既に受理されていた場合（409）。
 * これは失敗ではなく **二重送信を防げた印** なので、数え方を分ける。
 */
export type SendResult =
  | { ok: true; alreadyAccepted?: boolean }
  | { ok: false; status: number; detail: string; overQuota?: boolean };

async function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<SendResult> {
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token()}`,
        ...headers,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_MS),
    });
  } catch (e) {
    return { ok: false, status: 0, detail: e instanceof Error ? e.message : "送信できません" };
  }
  // LINE はログを提供しないので、こちらで残すしか追えなくなる
  // （開発ガイドラインが明示的に勧めている）。本文は残さず、識別子と結果だけ
  console.info(
    `[line] ${path} ${res.status} req=${res.headers.get("x-line-request-id") ?? "-"}`,
  );
  if (res.ok) return { ok: true };
  // 同じ再送鍵のリクエストが既に受理されている。二度送られていないので成功扱い
  if (res.status === 409) return { ok: true, alreadyAccepted: true };
  // 本文は原因の手がかり（どの項目が上限超えかが書かれている）。
  // ただし長さを切る ―― そのままログに流すと要求本文が丸ごと残る
  const detail = (await res.text().catch(() => "")).slice(0, 500);
  // 429 は「レート超過」と「今月の通数超過」の両方で返る。後者は待っても直らないので分ける
  const overQuota = res.status === 429 && /monthly limit/i.test(detail);
  return { ok: false, status: res.status, detail, overQuota };
}

function cap(messages: LineMessage[]): LineMessage[] {
  return messages.slice(0, MESSAGES_MAX);
}

/** 返信（replyToken は 1 回だけ使える・有効期限がある）。 */
export function reply(replyToken: string, messages: LineMessage[]): Promise<SendResult> {
  return post("/message/reply", { replyToken, messages: cap(messages) });
}

/**
 * こちらから送る。
 *
 * `retryKey` を付けると、同じ鍵での再送は LINE 側で二重送信にならない。
 * 一斉送信を途中から再開するときに、これが無いと同じ人に 2 回届く。
 */
export function push(
  to: string,
  messages: LineMessage[],
  retryKey?: string,
): Promise<SendResult> {
  return post(
    "/message/push",
    { to, messages: cap(messages) },
    retryKey ? { "x-line-retry-key": retryKey } : {},
  );
}

/** まとめて送る（同じ本文を複数の相手へ）。 */
export function multicast(
  to: string[],
  messages: LineMessage[],
  retryKey?: string,
): Promise<SendResult> {
  if (to.length > MULTICAST_MAX)
    throw new RangeError(`一度に送れる宛先は ${MULTICAST_MAX} 件までです`);
  return post(
    "/message/multicast",
    { to, messages: cap(messages) },
    retryKey ? { "x-line-retry-key": retryKey } : {},
  );
}

/** 今月の送信可能数の残り（一斉送信の前に確かめる）。 */
export async function quota(): Promise<{ limit: number | null; used: number } | null> {
  try {
    const headers = { authorization: `Bearer ${token()}` };
    const signal = AbortSignal.timeout(FETCH_MS);
    const [q, c] = await Promise.all([
      fetch(`${API}/message/quota`, { headers, signal }),
      fetch(`${API}/message/quota/consumption`, { headers, signal }),
    ]);
    if (!q.ok || !c.ok) return null;
    const qj = (await q.json()) as { type?: string; value?: number };
    const cj = (await c.json()) as { totalUsage?: number };
    return {
      // type が "none" なら上限なし
      limit: qj.type === "limited" ? (qj.value ?? 0) : null,
      used: cj.totalUsage ?? 0,
    };
  } catch {
    return null;
  }
}
