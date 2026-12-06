import { describe, it, expect, afterEach, vi } from "vitest";
import { isAuthConfigured, isAuthRequired, accessState } from "./auth";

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
