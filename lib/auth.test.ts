import { describe, it, expect, afterEach, vi } from "vitest";
import { isAuthConfigured, isAuthRequired, accessState, isStaff } from "./auth";

/**
 * 設定が欠けたときに **閉じる**ことを確かめる。
 *
 * ここが開いていると、一斉送信（取り消せない）を誰でも叩ける。
 * 実際に週次のセキュリティレビューが high として挙げた箇所。
 *
 * `NODE_ENV` は型のうえで書き換えられないので `vi.stubEnv` で差し替える。
 */

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("認証の設定が無いとき", () => {
  it("開発機だけ素通りする", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(isAuthRequired()).toBe(false);
  });

  it("本番では閉じる", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(isAuthRequired()).toBe(true);
  });

  it("NODE_ENV が未設定・不明な値でも閉じる", () => {
    vi.stubEnv("NODE_ENV", undefined);
    expect(isAuthRequired()).toBe(true);
    vi.stubEnv("NODE_ENV", "staging" as "production");
    expect(isAuthRequired()).toBe(true);
  });

  it("画面は「設定されていない」を出す（開発機では素通し）", async () => {
    vi.stubEnv("SUPABASE_URL", undefined);
    vi.stubEnv("SUPABASE_ANON_KEY", undefined);
    expect(isAuthConfigured()).toBe(false);

    vi.stubEnv("NODE_ENV", "production");
    expect(await accessState()).toEqual({ kind: "unconfigured" });

    vi.stubEnv("NODE_ENV", "development");
    expect(await accessState()).toEqual({ kind: "open" });
  });
});

/**
 * プランだけで通していたため、許可プランを持つ人なら **他の自治体の窓口でも**
 * 一斉送信ができた。この設置に入れる人は、この設置の設定で決める。
 */
describe("この設置の職員かどうか", () => {
  const who = (over: Partial<Parameters<typeof isStaff>[0]> = {}) => ({
    userId: "11111111-2222-3333-4444-555555555555",
    email: "staff@city.example.jp",
    displayName: "職員",
    plan: "pro",
    ...over,
  });

  it("どちらも未設定なら誰も通らない", () => {
    vi.stubEnv("LINE_ALLOWED_USERS", undefined);
    vi.stubEnv("LINE_ALLOWED_EMAIL_DOMAINS", undefined);
    expect(isStaff(who())).toBe(false);
  });

  it("利用者 ID で通す（大文字小文字は問わない）", () => {
    vi.stubEnv("LINE_ALLOWED_USERS", "11111111-2222-3333-4444-555555555555");
    expect(isStaff(who())).toBe(true);
    expect(isStaff(who({ userId: "99999999-2222-3333-4444-555555555555" }))).toBe(false);
  });

  it("メールのドメインで通す", () => {
    vi.stubEnv("LINE_ALLOWED_EMAIL_DOMAINS", "city.example.jp, other.example.jp");
    expect(isStaff(who())).toBe(true);
    expect(isStaff(who({ email: "someone@attacker.example" }))).toBe(false);
  });

  it("ドメインの部分一致では通さない", () => {
    vi.stubEnv("LINE_ALLOWED_EMAIL_DOMAINS", "city.example.jp");
    expect(isStaff(who({ email: "x@notcity.example.jp" }))).toBe(false);
    expect(isStaff(who({ email: "x@city.example.jp.attacker.example" }))).toBe(false);
  });

  it("メールが無い相手は、ドメインでは通らない", () => {
    vi.stubEnv("LINE_ALLOWED_EMAIL_DOMAINS", "city.example.jp");
    expect(isStaff(who({ email: "" }))).toBe(false);
  });
});
