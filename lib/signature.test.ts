import { describe, it, expect } from "vitest";
import { verifySignature, sign } from "./signature";

/**
 * 署名検証。
 *
 * LINE は送信元 IP を公開しないため、ネットワークで絞ることができない。
 * つまり **ここが唯一の関門** で、ここが緩いと誰でも住民の名前で申請を作れる。
 */

const secret = "0123456789abcdef0123456789abcdef";
const body = JSON.stringify({ destination: "U1", events: [] });

describe("verifySignature", () => {
  it("正しい署名を通す", () => {
    expect(verifySignature(body, sign(body, secret), secret)).toBe(true);
  });

  it("本体が 1 文字でも違えば落とす", () => {
    expect(verifySignature(`${body} `, sign(body, secret), secret)).toBe(false);
  });

  it("別のシークレットで作った署名を落とす", () => {
    expect(verifySignature(body, sign(body, "other-secret"), secret)).toBe(false);
  });

  it("署名が無ければ落とす", () => {
    expect(verifySignature(body, null, secret)).toBe(false);
    expect(verifySignature(body, "", secret)).toBe(false);
  });

  it("シークレットが空なら落とす（設定忘れで素通りさせない）", () => {
    expect(verifySignature(body, sign(body, secret), "")).toBe(false);
  });

  it("Base64 として読めない署名でも例外を投げない", () => {
    expect(verifySignature(body, "!!!not-base64!!!", secret)).toBe(false);
  });

  it("長さが違う署名でも例外を投げない", () => {
    expect(verifySignature(body, "YWJj", secret)).toBe(false);
  });

  it("日本語を含む本体でも一致する（UTF-8 で計算する）", () => {
    const jp = JSON.stringify({ text: "避難所はどこですか" });
    expect(verifySignature(jp, sign(jp, secret), secret)).toBe(true);
  });

  it("JSON を読み直して書き戻した本体では一致しない（生の本体で検証する理由）", () => {
    const resigned = JSON.stringify(JSON.parse(`{"a":1, "b":2}`));
    expect(verifySignature(resigned, sign(`{"a":1, "b":2}`, secret), secret)).toBe(false);
  });
});
