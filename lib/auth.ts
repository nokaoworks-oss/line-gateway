import { createHash } from "node:crypto";

/**
 * 職員のセッション解決（server 専用）。
 *
 * ログイン・課金・プランは要件マップ側（DepsMind / Supabase）が持っている。
 * **このサービスは認証基盤を持たない** ―― 持つと「同じ人が 2 回ログインする」
 * 「プランが 2 か所にある」という一番避けたい形になる。
 *
 * 検証は自前で JWT を開かず、発行元に問い合わせる。署名検証を手書きすると
 * alg 混同・exp 未確認・鍵の取り違えのどれかを必ず踏むが、
 * 「発行元に聞く」なら踏みようがない。往復のコストは短いキャッシュで消す。
 *
 * **認証を切るフラグは作らない。** 「Supabase の設定があるか」だけで判定する ――
 * フラグで無効化できるようにすると、本番でそれが立っていた事故が必ず起きる。
 * 設定が無い場合は、認証そのものが存在しない単体インストールとして動く。
 *
 * ここが守るのは **職員向けの経路だけ**。住民からの Webhook は署名検証が関門で、
 * そちらにセッションは無い（`app/api/line/webhook/route.ts`）。
 */

export type Session = { userId: string; email: string; displayName: string; plan: string };

/** 認可で止まったことを表す共通の親。 */
export abstract class AccessError extends Error {}

export class NotAuthenticatedError extends AccessError {
  constructor(message = "ログインが必要です") {
    super(message);
    this.name = "NotAuthenticatedError";
  }
}

export class NotEntitledError extends AccessError {
  constructor(message: string) {
    super(message);
    this.name = "NotEntitledError";
  }
}

const url = () => process.env.SUPABASE_URL?.replace(/\/+$/, "") ?? "";
const anonKey = () => process.env.SUPABASE_ANON_KEY ?? "";

/** 認証を伴う運用かどうか。設定が無ければ単体インストール（認証なし）。 */
export function isAuthConfigured(): boolean {
  return url() !== "" && anonKey() !== "";
}

/**
 * 設定が無いことを失敗として扱うかどうか。
 *
 * 開発中（`NODE_ENV=development`）だけ素通しにする。それ以外では
 * **設定の欠落で開けない**。`.env` の記入漏れ 1 つで、一斉送信のように
 * 取り消せない操作を持つ経路が誰でも叩ける状態になるため ――
 * 公開の構成（基盤の cloudflared から名前で出す）では実際にその形になる。
 *
 * `NODE_ENV` が未設定・不明な値のときも **閉じる側**へ倒す。
 * これは「認証を切るフラグ」ではない ―― 切る手段は無く、
 * 開発機だけが素通りする。
 */
export function isAuthRequired(): boolean {
  return process.env.NODE_ENV !== "development";
}

/**
 * この窓口を使えるプラン。認証運用では **必ず明示する**。
 * 未設定なら誰も入れない（開いたまま公開されるより、入れないほうがましなので）。
 */
function allowedPlans(): string[] {
  return (process.env.LINE_ALLOWED_PLANS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * この設置（自治体）の窓口に入れる職員。**プランだけでは足りない。**
 *
 * プランは要件マップ（課金側）の属性なので、許可されたプランの利用者なら
 * 誰でも ―― 他の自治体の人でも ―― 職員向けの API が通ってしまっていた。
 * 一斉送信は取り消せないので、ここは必ずこの設置側で決める。
 *
 * 利用者 ID（Supabase の uuid）かメールのドメインで照合する。
 * **どちらも未設定なら誰も入れない** ―― `LINE_ALLOWED_PLANS` と同じ構えで、
 * 忘れたときは入れないほうがましなので。Cloudflare Access も同じことを
 * 外側でやるが、基盤の Docker ネットワーク内（http://line:3000）からは
 * Access を通らずに届くため、アプリ自身にも関門が要る。
 */
function allowedStaff(): { ids: string[]; domains: string[] } {
  const list = (name: string) =>
    (process.env[name] ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  return { ids: list("LINE_ALLOWED_USERS"), domains: list("LINE_ALLOWED_EMAIL_DOMAINS") };
}

/** この設置の職員か（純関数。テストから直接確かめる）。 */
export function isStaff(s: Session): boolean {
  const { ids, domains } = allowedStaff();
  if (ids.includes(s.userId.toLowerCase())) return true;
  const at = s.email.lastIndexOf("@");
  if (at < 0) return false;
  return domains.includes(s.email.slice(at + 1).toLowerCase());
}

type Cached = { until: number; session: Session };
const g = globalThis as unknown as { __lineGatewaySessions?: Map<string, Cached> };
const cache = () => (g.__lineGatewaySessions ??= new Map());

/** 失効を最大このミリ秒だけ引きずる。短くすると往復が増え、長くすると解約が効くのが遅れる。 */
const CACHE_MS = 60_000;

/** 発行元が応答しないときに全リクエストが詰まらないように打ち切る。 */
const FETCH_MS = 5_000;

/** 期限切れを捨てる。放っておくと、見たトークンの数だけ際限なく溜まる。 */
function sweep(): void {
  const now = Date.now();
  for (const [k, v] of cache()) if (v.until <= now) cache().delete(k);
}

/**
 * リクエストからアクセストークンを取り出す。
 *
 * 同じ親ドメインに置く前提なので、Supabase が発行した cookie をそのまま読む
 * （長いトークンは `...auth-token.0`, `.1` と分割されるので連結する）。
 * サーバ間・SDK からの呼び出し用に Authorization ヘッダも受ける。
 */
async function tokenFromRequest(): Promise<string | null> {
  const { cookies, headers } = await import("next/headers");
  const auth = (await headers()).get("authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  if (bearer) return bearer[1].trim();

  // 分割されたチャンクは **数値で**並べる。文字列順にすると
  // ".10" が ".2" より前に来て、トークンが繋ぎ違う（10 個を超えたときだけ壊れる）
  const chunkNo = (name: string) => {
    const m = /\.(\d+)$/.exec(name);
    return m ? Number(m[1]) : -1;
  };
  const parts = (await cookies())
    .getAll()
    .filter((c) => /^sb-.*-auth-token(\.\d+)?$/.test(c.name))
    .sort((a, b) => chunkNo(a.name) - chunkNo(b.name))
    .map((c) => c.value);
  if (parts.length === 0) return null;

  let raw = parts.join("");
  if (raw.startsWith("base64-")) {
    try {
      raw = Buffer.from(raw.slice("base64-".length), "base64").toString("utf8");
    } catch {
      return null;
    }
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && "access_token" in parsed) {
      const t = (parsed as { access_token: unknown }).access_token;
      return typeof t === "string" && t !== "" ? t : null;
    }
  } catch {
    // cookie が JSON でない形（素のトークン）で入っている場合はそのまま使う
    return raw.includes(".") ? raw : null;
  }
  return null;
}

type AuthUser = { id: string; email: string };
type Profile = { plan?: unknown; display_name?: unknown };

/** 発行元にトークンを渡して本人を確かめる。ここが唯一の検証点。 */
async function verify(token: string): Promise<AuthUser | null> {
  const res = await fetch(`${url()}/auth/v1/user`, {
    headers: { apikey: anonKey(), authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!res.ok) return null;
  const body: unknown = await res.json();
  if (!body || typeof body !== "object" || !("id" in body)) return null;
  const id = (body as { id: unknown }).id;
  if (typeof id !== "string" || id === "") return null;
  const email = (body as { email?: unknown }).email;
  return { id, email: typeof email === "string" ? email : "" };
}

/**
 * プラン・表示名を本人のトークンで読む。
 * 特権キー（service_role）はこちらに置かない ――
 * 置けば、その鍵が漏れた瞬間に全利用者のデータが読める。
 */
async function profileOf(userId: string, token: string): Promise<Profile> {
  const res = await fetch(
    `${url()}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=*&limit=1`,
    {
      headers: { apikey: anonKey(), authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_MS),
    },
  );
  if (!res.ok) return {};
  const rows: unknown = await res.json();
  return Array.isArray(rows) && rows.length && typeof rows[0] === "object" && rows[0]
    ? (rows[0] as Profile)
    : {};
}

/**
 * いまのセッション。認証運用でなければ null（単体インストール）。
 * 認証運用でトークンが無い・失効している場合も null を返す ―― 判断は呼び出し側。
 */
export async function currentSession(): Promise<Session | null> {
  if (!isAuthConfigured()) return null;

  let token: string | null;
  try {
    token = await tokenFromRequest();
  } catch {
    return null; // リクエストスコープ外（テスト・ビルド時・バッチ）
  }
  if (!token) return null;

  const key = createHash("sha256").update(token).digest("hex");
  const hit = cache().get(key);
  if (hit && hit.until > Date.now()) return hit.session;

  const user = await verify(token);
  if (!user) {
    cache().delete(key);
    return null;
  }
  const profile = await profileOf(user.id, token);
  const session: Session = {
    userId: user.id,
    email: user.email,
    displayName:
      typeof profile.display_name === "string" && profile.display_name !== ""
        ? profile.display_name
        : user.email || user.id,
    plan: typeof profile.plan === "string" ? profile.plan : "",
  };

  sweep();
  cache().set(key, { until: Date.now() + CACHE_MS, session });
  return session;
}

/**
 * 入れる人かどうか。**通らない理由を型で分ける** ―― 画面は
 * 「ログインして」と「プランを上げて」を別の案内にする必要があるため。
 */
export async function requireSession(): Promise<Session> {
  const s = await currentSession();
  if (!s) throw new NotAuthenticatedError();
  const allowed = allowedPlans();
  if (allowed.length === 0)
    throw new NotEntitledError(
      "この窓口を使えるプランが設定されていません（LINE_ALLOWED_PLANS）",
    );
  if (!allowed.includes(s.plan))
    throw new NotEntitledError("お使いのプランではこの窓口を利用できません");
  const staff = allowedStaff();
  if (staff.ids.length === 0 && staff.domains.length === 0)
    throw new NotEntitledError(
      "この窓口に入れる職員が設定されていません（LINE_ALLOWED_USERS / LINE_ALLOWED_EMAIL_DOMAINS）",
    );
  if (!isStaff(s))
    throw new NotEntitledError("この窓口の職員として登録されていません");
  return s;
}

/** 画面の出し分け用: 入れるか、入れないならなぜか。例外を投げない。 */
export async function accessState(): Promise<
  | { kind: "open" }
  | { kind: "unconfigured" }
  | { kind: "session"; session: Session }
  | { kind: "login" }
  | { kind: "plan"; reason: string }
> {
  if (!isAuthConfigured())
    return isAuthRequired() ? { kind: "unconfigured" } : { kind: "open" };
  try {
    return { kind: "session", session: await requireSession() };
  } catch (e) {
    if (e instanceof NotEntitledError) return { kind: "plan", reason: e.message };
    return { kind: "login" };
  }
}
