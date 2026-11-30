import { describe, it, expect } from "vitest";
import { normalizeAnswer } from "./answer";
import { surveyQuestion } from "@/lib/schema";

/**
 * 入力の読み取り。
 *
 * 守りたいのは「書き方だけを直し、意味は変えない」こと。
 * 読めない値を無理に数字や日付に寄せると、
 * 誰も確かめないまま辻褄の合った申請ができあがる。
 */

const q = (over: Record<string, unknown>) =>
  surveyQuestion.parse({ id: "q", column: "c", label: "人数", ...over });

describe("normalizeAnswer", () => {
  it("全角の数字を半角にする", () => {
    expect(normalizeAnswer(q({ input: "number" }), "３")).toEqual({ ok: true, value: "3" });
  });

  it("桁区切りを外す", () => {
    expect(normalizeAnswer(q({ input: "number" }), "1,200")).toEqual({
      ok: true,
      value: "1200",
    });
  });

  it("数字でない答えを数字にしない", () => {
    const r = normalizeAnswer(q({ input: "number" }), "3人くらい");
    expect(r.ok).toBe(false);
  });

  it("日付の区切りを揃える", () => {
    for (const given of ["2026-04-01", "2026/4/1", "2026.4.1", "２０２６／４／１"])
      expect(normalizeAnswer(q({ input: "date" }), given)).toEqual({
        ok: true,
        value: "2026-04-01",
      });
  });

  it("存在しない日付を繰り上げない", () => {
    const r = normalizeAnswer(q({ input: "date" }), "2026-02-31");
    expect(r).toEqual({ ok: false, message: "その日付は存在しません。" });
  });

  it("日付でない答えを受けない", () => {
    expect(normalizeAnswer(q({ input: "date" }), "来週").ok).toBe(false);
  });

  it("選択肢は値でも見出しでも受け取る", () => {
    const sel = q({
      input: "select",
      options: [
        { value: "yes", label: "利用する" },
        { value: "no", label: "利用しない" },
      ],
    });
    expect(normalizeAnswer(sel, "yes")).toEqual({ ok: true, value: "yes" });
    expect(normalizeAnswer(sel, "利用しない")).toEqual({ ok: true, value: "no" });
  });

  it("選択肢に無い答えは受けない", () => {
    const sel = q({ input: "select", options: [{ value: "yes", label: "利用する" }] });
    expect(normalizeAnswer(sel, "たぶん").ok).toBe(false);
  });

  it("マスタ由来の選択肢も同じ扱いにする", () => {
    const sel = q({ input: "select" });
    expect(normalizeAnswer(sel, "中央区", [{ value: "01", label: "中央区" }])).toEqual({
      ok: true,
      value: "01",
    });
  });

  it("必須の質問は空で通さない", () => {
    expect(normalizeAnswer(q({ input: "text", required: true }), "  ").ok).toBe(false);
  });

  it("任意の質問は空を「答えなかった」として通す", () => {
    expect(normalizeAnswer(q({ input: "text", required: false }), "")).toEqual({
      ok: true,
      value: "",
    });
  });

  it("前後の空白を落とす", () => {
    expect(normalizeAnswer(q({ input: "text" }), "  田中  ")).toEqual({
      ok: true,
      value: "田中",
    });
  });
});

describe("時刻と日時", () => {
  it("時刻の桁を揃える", () => {
    expect(normalizeAnswer(q({ input: "time" }), "9:05")).toEqual({ ok: true, value: "09:05" });
    expect(normalizeAnswer(q({ input: "time" }), "１４：３０")).toEqual({
      ok: true,
      value: "14:30",
    });
  });

  it("存在しない時刻を受けない", () => {
    expect(normalizeAnswer(q({ input: "time" }), "25:00").ok).toBe(false);
    expect(normalizeAnswer(q({ input: "time" }), "12:99").ok).toBe(false);
  });

  it("日時は日付と時刻の両方を検める", () => {
    expect(normalizeAnswer(q({ input: "datetime" }), "2026/4/1 9:05")).toEqual({
      ok: true,
      value: "2026-04-01T09:05",
    });
    expect(normalizeAnswer(q({ input: "datetime" }), "2026-02-31T10:00").ok).toBe(false);
  });
});

describe("選んで答える種類は、文字では受けない", () => {
  it("複数選択は選択肢から選ばせる", () => {
    const r = normalizeAnswer(q({ input: "multiselect" }), "中央");
    expect(r).toEqual({ ok: false, message: "下の選択肢から選んでください（複数選べます）。" });
  });

  it("位置情報はボタンから送らせる", () => {
    expect(normalizeAnswer(q({ input: "location" }), "中央区役所のあたり").ok).toBe(false);
  });
});
