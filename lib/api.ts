import { NextResponse } from "next/server";
import { ZodError, type z } from "zod";
import {
  NotAuthenticatedError,
  NotEntitledError,
  isAuthConfigured,
  isAuthRequired,
  requireSession,
} from "@/lib/auth";
import { PlatformError } from "@/lib/platform";

/**
 * 職員向け経路の共通の包み（入れる人の判定＋入力検証＋失敗の写し）。
 *
 * 住民からの Webhook は **これを通さない**。相手は LINE プラットフォームで
 * セッションもプランも無く、その代わりの関門が署名検証だから
 * （関門を 2 つにすると、どちらが効いているのか誰も言えなくなる）。
 */

/**
 * 認可で止まったものを HTTP に写す。該当しなければ null。
 *
 * 401 と 403 を分けるのは、画面が「ログインして」と「プランを上げて」を
 * 別の案内にする必要があるため。ひとまとめにすると、料金を払えば解決する人が
 * ログインを試し続ける。
 */
function authResponse(e: unknown): NextResponse | null {
  if (e instanceof NotAuthenticatedError)
    return NextResponse.json({ error: e.message, login: true }, { status: 401 });
  if (e instanceof NotEntitledError)
    return NextResponse.json({ error: e.message, plan: true }, { status: 403 });
  return null;
}

export function errorResponse(e: unknown): NextResponse {
  const auth = authResponse(e);
  if (auth) return auth;
  // Zod の生エラーは JSON の塊で、内部スキーマの形をそのまま外に見せてしまう。
  // 人にも読めないので、どこが悪いかだけ返す
  if (e instanceof ZodError) {
    const first = e.issues[0];
    const where = first?.path.join(".") || "入力";
    return NextResponse.json(
      { error: `定義の形が正しくありません（${where}）` },
      { status: 422 },
    );
  }
  // 基盤に繋がらない・断られた。こちらの入力の問題ではないので 502 で返す ――
  // 422 にすると、職員は自分の入力を直そうとして原因から遠ざかる
  if (e instanceof PlatformError)
    return NextResponse.json(
      { error: `基盤（FDE_moc）と通信できません: ${e.message}`, platform: true },
      { status: 502 },
    );
  return NextResponse.json(
    { error: e instanceof Error ? e.message : "処理に失敗しました" },
    { status: 422 },
  );
}

/**
 * 入口で 1 回だけ「入ってよい人か」を確かめる。
 *
 * ハンドラを呼ぶ **前**に確かめる。奥で投げた例外に頼ると、途中の catch に
 * 飲まれて「未ログインなのに 200 と空」を返す経路が残る（基盤で実際に起きた）。
 *
 * 入力検証より先に置くのも意図的 ―― 後に置くと、未ログインの相手に
 * 「その項目は配列であるべき」といった検証スキーマを教えてしまう。
 */
async function denyIfNotAllowed(): Promise<NextResponse | null> {
  if (!isAuthConfigured()) {
    // 開発機だけ素通し。それ以外は設定の欠落で閉じる（`isAuthRequired`）。
    // 503 にするのは、これが相手の問題ではなく **この設置の問題**だから ――
    // 401 で返すと、職員は自分のログインを疑って原因から遠ざかる。
    if (!isAuthRequired()) return null;
    return NextResponse.json(
      {
        error: "職員の認証が設定されていません（SUPABASE_URL / SUPABASE_ANON_KEY）",
        misconfigured: true,
      },
      { status: 503 },
    );
  }
  try {
    await requireSession();
    return null;
  } catch (e) {
    return authResponse(e) ?? errorResponse(e);
  }
}

/**
 * 別のサイトに置かれた仕掛けから、職員の cookie 付きで叩かれていないかを確かめる（CSRF）。
 *
 * 認証は親ドメインで共有する Supabase の cookie なので、同じサイトの別の
 * サブドメイン（基盤・要件マップ）に書き込める相手がいると、そこからの POST に
 * cookie が付く。`Sec-Fetch-Site` はブラウザが自分で付ける値で中身から偽れないので
 * これを見る ―― `same-site`（兄弟のサブドメイン）では通さず、`same-origin` だけ通す。
 *
 * ヘッダが無いときは通す。付けないのはブラウザ以外（curl・サーバ間）で、
 * そこには cookie が無いので CSRF にならない。`Origin` と自分の URL を比べる作りには
 * **しない** ―― トンネルの内側ではリクエストの URL が公開のホスト名と違う。
 *
 * 住民からの Webhook はここを通らない（関門は署名検証）。
 */
function denyIfCrossSite(req: Request): NextResponse | null {
  if (req.method === "GET" || req.method === "HEAD") return null;
  const site = req.headers.get("sec-fetch-site");
  if (!site || site === "same-origin" || site === "none") return null;
  return NextResponse.json({ error: "別のサイトからの操作は受け付けません" }, { status: 403 });
}

export function withValidation<T>(
  schema: z.ZodType<T>,
  handler: (data: T, req: Request) => Promise<NextResponse>,
) {
  return async (req: Request) => {
    const denied = await denyIfNotAllowed();
    if (denied) return denied;
    const cross = denyIfCrossSite(req);
    if (cross) return cross;
    // JSON だと名乗らせる。別サイトのフォームから出せるのは text/plain などに限られるので、
    // ここを必須にするだけで、Sec-Fetch-Site を付けないブラウザ経由の抜け道も塞がる。
    if (!(req.headers.get("content-type") ?? "").includes("application/json"))
      return NextResponse.json(
        { error: "Content-Type: application/json が必要です" },
        { status: 415 },
      );
    let parsed: ReturnType<typeof schema.safeParse>;
    try {
      parsed = schema.safeParse(await req.json().catch(() => null));
    } catch (e) {
      // 検証そのものが落ちることがある。入れ子が深い JSON を渡されると
      // Zod の再帰がスタックを使い切る（実測で深さ 2,000〜3,000 で RangeError）。
      // 「入力が悪い」として 400 で返す ―― 500 にすると、送った側は
      // 自分の入力が原因だと分からず、サーバの不調を疑って待ってしまう。
      if (e instanceof RangeError)
        return NextResponse.json(
          { error: "入力が大きすぎるか、入れ子が深すぎます" },
          { status: 400 },
        );
      throw e;
    }
    if (!parsed.success) return NextResponse.json({ error: "invalid input" }, { status: 400 });
    try {
      return await handler(parsed.data, req);
    } catch (e) {
      return errorResponse(e);
    }
  };
}

/**
 * 入力を取らない経路（GET など）を包む。
 *
 * 認可以外は 500 のまま返す。`errorResponse` の既定（422＝入力が悪い）に
 * 倒さないのは、ここには入力が無いため。入力が無いのに「入力が悪い」と言うと、
 * 原因を探す先を誤らせる。
 */
export function withRoute<A extends unknown[]>(
  handler: (...args: A) => Promise<NextResponse>,
): (...args: A) => Promise<NextResponse> {
  return async (...args: A) => {
    const denied = await denyIfNotAllowed();
    if (denied) return denied;
    // 入力を取らない経路でも DELETE は状態を変える（アンケート定義の削除）。
    // Request が渡ってくる形なら同じ関門を通す。
    if (args[0] instanceof Request) {
      const cross = denyIfCrossSite(args[0]);
      if (cross) return cross;
    }
    try {
      return await handler(...args);
    } catch (e) {
      const auth = authResponse(e);
      if (auth) return auth;
      if (e instanceof PlatformError) return errorResponse(e);
      console.error("[route]", e);
      return NextResponse.json({ error: "処理に失敗しました" }, { status: 500 });
    }
  };
}
