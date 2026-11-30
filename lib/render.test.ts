import { describe, it, expect } from "vitest";
import {
  renderQuestion,
  renderReview,
  encodePostback,
  decodePostback,
  choiceLabel,
  QUICK_REPLY_MAX,
} from "./render";
import { walk } from "./survey";
import { surveyDef, surveyQuestion } from "@/lib/schema";

/**
 * 質問 → LINE メッセージ。
 *
 * 守りたいのは「選べない選択肢が黙って生まれない」こと。
 * LINE のクイックリプライは 13 個までなので、町名のような長いマスタは必ず超える。
 * 超えた分を切り捨てると、住民の側では「自分の町が無い」ようにしか見えない。
 */

const def = surveyDef.parse({
  id: "s1",
  label: "s",
  dataset: "d",
  idColumn: "id",
  userColumn: "u",
  questions: [{ id: "q1", column: "c1", label: "お住まいの地区", input: "select" }],
});

const q = (over: Record<string, unknown> = {}) =>
  surveyQuestion.parse({ id: "q1", column: "c1", label: "お住まいの地区", ...over });

const choices = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ value: `v${i}`, label: `${i}丁目` }));

describe("renderQuestion", () => {
  it("自由入力はクイックリプライを付けない（必須のとき）", () => {
    const r = renderQuestion(def, q({ input: "text", required: true }));
    expect(r.messages[0].quickReply).toBeUndefined();
    expect(r.messages[0].text).toBe("お住まいの地区");
  });

  it("任意の質問には「回答しない」を出す", () => {
    const r = renderQuestion(def, q({ input: "text", required: false }));
    const labels = r.messages[0].quickReply?.items.map((i) => i.action.label);
    expect(labels).toEqual(["回答しない"]);
  });

  it("選択肢は postback にする", () => {
    const r = renderQuestion(def, q({ input: "select", required: true }), {
      choices: choices(3),
    });
    const items = r.messages[0].quickReply?.items ?? [];
    expect(items).toHaveLength(3);
    expect(decodePostback((items[0].action as { data: string }).data)).toEqual({
      kind: "answer",
      survey: "s1",
      question: "q1",
      value: "v0",
    });
  });

  it("13 個を超えたら切り捨てずに頁を分ける", () => {
    const all = choices(30);
    const first = renderQuestion(def, q({ input: "select", required: true }), { choices: all });
    const items = first.messages[0].quickReply?.items ?? [];
    expect(items).toHaveLength(QUICK_REPLY_MAX);
    expect(first.hasMore).toBe(true);
    expect(items[items.length - 1].action.label).toBe("次の選択肢 ▶");

    // 全部の頁をたどれば、すべての選択肢に到達できる
    const reached = new Set<string>();
    let page = 0;
    for (;;) {
      const r = renderQuestion(def, q({ input: "select", required: true }), {
        choices: all,
        page,
      });
      for (const it of r.messages[0].quickReply?.items ?? []) {
        const d = decodePostback((it.action as { data?: string }).data ?? "");
        if (d?.kind === "answer") reached.add(d.value);
      }
      if (!r.hasMore) break;
      page += 1;
      // 頁送りが終わらない定義になっていないことも同時に確かめる
      expect(page).toBeLessThan(10);
    }
    expect(reached.size).toBe(30);
  });

  it("「戻る」「回答しない」の枠を取っても選択肢が押し出されない", () => {
    const r = renderQuestion(def, q({ input: "select", required: false }), {
      choices: choices(30),
      canGoBack: true,
    });
    const items = r.messages[0].quickReply?.items ?? [];
    expect(items.length).toBeLessThanOrEqual(QUICK_REPLY_MAX);
    const labels = items.map((i) => i.action.label);
    expect(labels).toContain("回答しない");
    expect(labels).toContain("◀ 前の質問");
    expect(labels).toContain("次の選択肢 ▶");
  });

  it("送れない長さの値は黙って消さずに挙げる", () => {
    const long = "x".repeat(400);
    const r = renderQuestion(def, q({ input: "select", required: true }), {
      choices: [{ value: long, label: "長い" }, ...choices(2)],
    });
    expect(r.issues[0]).toContain("長すぎて送れません");
    expect(r.messages[0].quickReply?.items).toHaveLength(2);
  });

  it("長い見出しは 20 文字に収める", () => {
    const r = renderQuestion(def, q({ input: "select", required: true }), {
      choices: [{ value: "v", label: "あ".repeat(40) }],
    });
    expect(r.messages[0].quickReply?.items[0].action.label.length).toBe(20);
  });

  it("日付は日時選択にする", () => {
    const r = renderQuestion(def, q({ input: "date", required: true }));
    expect(r.messages[0].quickReply?.items[0].action).toMatchObject({
      type: "datetimepicker",
      mode: "date",
    });
  });

  it("画像はカメラとアルバムを出す", () => {
    const r = renderQuestion(def, q({ input: "image", required: true }));
    expect(r.messages[0].quickReply?.items.map((i) => i.action.type)).toEqual([
      "camera",
      "cameraRoll",
    ]);
  });
});

describe("postback の読み書き", () => {
  it("往復する", () => {
    const cases = [
      { kind: "answer", survey: "s", question: "q", value: "値 & = ?" },
      { kind: "skip", survey: "s", question: "q" },
      { kind: "back", survey: "s" },
      { kind: "page", survey: "s", question: "q", page: 2 },
      { kind: "submit", survey: "s" },
      { kind: "cancel", survey: "s" },
    ] as const;
    for (const c of cases) expect(decodePostback(encodePostback(c))).toEqual(c);
  });

  it("読めない形は null（前の形のボタンを押されても落ちない）", () => {
    expect(decodePostback("")).toBeNull();
    expect(decodePostback("なにか")).toBeNull();
    expect(decodePostback("k=answer&s=s")).toBeNull();
    expect(decodePostback("k=page&s=s&q=q&p=-1")).toBeNull();
    expect(decodePostback("k=unknown&s=s")).toBeNull();
  });
});

describe("renderReview", () => {
  const branching = surveyDef.parse({
    id: "s2",
    label: "s",
    dataset: "d",
    idColumn: "id",
    userColumn: "u",
    questions: [
      {
        id: "q1",
        column: "c1",
        label: "利用しますか",
        input: "select",
        required: true,
        options: [
          { value: "yes", label: "利用する" },
          { value: "no", label: "利用しない" },
        ],
        next: [{ when: [{ attribute: "q1", op: "eq", value: "no" }] }],
      },
      { id: "q2", column: "c2", label: "人数", input: "number", required: true },
    ],
  });

  it("経路から外れた回答は確認画面に出ない", () => {
    const w = walk(branching, { q1: "no", q2: "5" });
    const text = renderReview(branching, w.path, w.kept)[0].text;
    expect(text).toContain("利用しますか");
    expect(text).not.toContain("人数");
  });

  it("選択肢は値ではなく見出しで見せる", () => {
    const w = walk(branching, { q1: "no" });
    const text = renderReview(branching, w.path, w.kept, (qq, v) => choiceLabel(qq, v))[0].text;
    expect(text).toContain("利用しない");
    expect(text).not.toContain("→ no");
  });

  it("送信・修正・やめるを出す", () => {
    const w = walk(branching, { q1: "no" });
    const labels = renderReview(branching, w.path, w.kept)[0].quickReply?.items.map(
      (i) => i.action.label,
    );
    expect(labels).toEqual(["送信する", "◀ 修正する", "やめる"]);
  });
});

describe("複数選択", () => {
  const mq = (over: Record<string, unknown> = {}) =>
    q({
      input: "multiselect",
      required: true,
      options: [
        { value: "a", label: "食物アレルギー" },
        { value: "b", label: "車椅子" },
        { value: "c", label: "乳幼児" },
      ],
      ...over,
    });

  it("選んだものに印が付き、押すと外せる", () => {
    const r = renderQuestion(def, mq(), { picked: ["b"] });
    const items = r.messages[0].quickReply?.items ?? [];
    const labels = items.map((i) => i.action.label);
    expect(labels).toContain("✓ 車椅子");
    expect(labels).toContain("食物アレルギー");
    const car = items.find((i) => i.action.label === "✓ 車椅子")!;
    expect((car.action as { displayText?: string }).displayText).toBe("車椅子 を外す");
  });

  it("押すのは answer ではなく pick（この時点では確定しない）", () => {
    const r = renderQuestion(def, mq());
    const first = r.messages[0].quickReply!.items[0].action as { data: string };
    expect(decodePostback(first.data)).toEqual({
      kind: "pick",
      survey: "s1",
      question: "q1",
      value: "a",
    });
  });

  it("「選び終わった」が出て、選んだ数が分かる", () => {
    const none = renderQuestion(def, mq()).messages[0].quickReply!.items;
    expect(none.map((i) => i.action.label)).toContain("選び終わった");
    const some = renderQuestion(def, mq(), { picked: ["a", "c"] }).messages[0].quickReply!
      .items;
    expect(some.map((i) => i.action.label)).toContain("選び終わった（2）");
    const done = some.find((i) => i.action.label === "選び終わった（2）")!;
    expect(decodePostback((done.action as { data: string }).data)).toEqual({
      kind: "done",
      survey: "s1",
      question: "q1",
    });
  });

  it("「選び終わった」の枠を取っても選択肢が押し出されない", () => {
    const r = renderQuestion(def, mq({ required: false, options: choices(30) }), {
      choices: choices(30),
      canGoBack: true,
    });
    const items = r.messages[0].quickReply?.items ?? [];
    expect(items.length).toBeLessThanOrEqual(QUICK_REPLY_MAX);
    const labels = items.map((i) => i.action.label);
    expect(labels).toContain("選び終わった");
    expect(labels).toContain("回答しない");
    expect(labels).toContain("◀ 前の質問");
    expect(labels).toContain("次の選択肢 ▶");
  });

  it("複数の値は見出しに直して並べる", () => {
    expect(choiceLabel(mq(), "a;c")).toBe("食物アレルギー、乳幼児");
    expect(choiceLabel(mq(), "")).toBe("");
  });
});

describe("位置情報・時刻・日時", () => {
  it("位置情報はボタンを出す", () => {
    const r = renderQuestion(def, q({ input: "location", required: true }));
    expect(r.messages[0].quickReply?.items[0].action).toEqual({
      type: "location",
      label: "位置情報を送る",
    });
    expect(r.messages[0].text).toContain("位置情報を送ってください");
  });

  it("時刻・日時は日時選択の mode が変わる", () => {
    for (const [input, mode] of [
      ["date", "date"],
      ["time", "time"],
      ["datetime", "datetime"],
    ] as const) {
      const r = renderQuestion(def, q({ input, required: true }));
      expect(r.messages[0].quickReply?.items[0].action).toMatchObject({
        type: "datetimepicker",
        mode,
      });
    }
  });
});
