import { createHmac, timingSafeEqual } from "crypto";

/**
 * LINE からの Webhook が本物かを確かめる（server 専用）。
 *
 * ここが **この経路の唯一の関門**。LINE の開発ガイドラインは
 * 「LINEプラットフォームのIPアドレスは開示されず、予告なく変わることがあるため、
 * 送信元IPで制限しない。不正なリクエストの拒否には署名検証を使う」と明記している。
 * つまり Cloudflare 側で IP を絞る選択肢は無く、ここだけで守る。
 *
 * 検証はボディの**生の文字列**に対して行う。parse も整形も escape 解釈もしてはいけない
 * ―― JSON を読み直して再直列化すると空白や並びが変わり、署名が一致しなくなる。
 * だから Route Handler では req.json() を呼ばず req.text() を先に取る。
 */

/** 署名が入ってくるヘッダ名（小文字。Next のヘッダは小文字で引く）。 */
export const SIGNATURE_HEADER = "x-line-signature";

/**
 * 署名を検証する。
 *
 * 比較は長さが違っても落ちないようにしてから timingSafeEqual に渡す。
 * 文字列の `===` だと先頭から順に比べて不一致で打ち切るため、
 * 一致した文字数が応答時間に出る（総当たりの手がかりになる）。
 */
export function verifySignature(
  rawBody: string,
  signature: string | null | undefined,
  channelSecret: string,
): boolean {
  if (!signature || !channelSecret) return false;
  const expected = createHmac("sha256", channelSecret).update(rawBody, "utf8").digest();
  let got: Buffer;
  try {
    got = Buffer.from(signature, "base64");
  } catch {
    return false;
  }
  // 長さが違う＝そもそも別物。timingSafeEqual は長さ違いで例外を投げるので先に弾く
  if (got.length !== expected.length) return false;
  return timingSafeEqual(got, expected);
}

/** 署名を作る（テストと、こちらから送る必要が出たときのため）。 */
export function sign(rawBody: string, channelSecret: string): string {
  return createHmac("sha256", channelSecret).update(rawBody, "utf8").digest("base64");
}
