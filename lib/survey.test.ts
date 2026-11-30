import { describe, it, expect } from "vitest";
import { walk, back, isComplete, problems } from "./survey";
import { surveyDef } from "@/lib/schema";

/**
 * アンケートの進行。
 *
 * ここが緩むと、住民が提出した回答そのものが狂う ―― 後から直せない種類の壊れ方なので、
 * 性質として書き下しておく。守りたいのは次の 3 つ。
 *  - 枝を変えたら、前の枝の回答は **分岐の判定からも提出内容からも消える**
 *  - 「聞いたが答えなかった」と「まだ聞いていない」が混ざらない
 *  - 定義が壊れていても無限に回らない
 */

const def = surveyDef.parse({
  id: "shelter",
  label: "避難所の利用について",
  dataset: "ds_survey",
  idColumn: "id",
  userColumn: "line_user",
  questions: [
    {
      id: "q1",
      column: "needs",
      label: "避難所を利用しますか",
      input: "select",
      required: true,
      options: [
        { value: "yes", label: "利用する" },
        { value: "no", label: "利用しない" },
      ],
      // 「利用しない」なら以降は聞かない（to を省く＝打ち切り）
      next: [{ when: [{ attribute: "q1", op: "eq", value: "no" }], to: undefined }],
    },
    {
      id: "q2",
      column: "people",
      label: "何人で避難しますか",
      input: "number",
      required: true,
      next: [{ when: [{ attribute: "q2", op: "gte", value: "5" }], to: "q4" }],
    },
    { id: "q3", column: "pet", label: "ペットはいますか", input: "text", required: false },
    { id: "q4", column: "note", label: "その他ご要望", input: "text", required: false },
  ],
});

describe("walk", () => {
  it("最初は 1 問目を聞く", () => {
    const w = walk(def, {});
    expect(w.next?.id).toBe("q1");
    expect(w.kept).toEqual({});
  });

  it("打ち切りの分岐に当たると、残りを聞かずに終わる", () => {
    const w = walk(def, { q1: "no" });
    expect(w.next).toBeNull();
    expect(w.path.map((q) => q.id)).toEqual(["q1"]);
    expect(isComplete(def, { q1: "no" })).toBe(true);
  });

  it("分岐に当たらなければ定義の順に進む", () => {
    expect(walk(def, { q1: "yes" }).next?.id).toBe("q2");
    expect(walk(def, { q1: "yes", q2: "2" }).next?.id).toBe("q3");
  });

  it("条件に当たると飛ばす", () => {
    expect(walk(def, { q1: "yes", q2: "5" }).next?.id).toBe("q4");
  });

  it("空文字は「聞いたが答えなかった」で、同じ質問を聞き直さない", () => {
    const w = walk(def, { q1: "yes", q2: "2", q3: "" });
    expect(w.next?.id).toBe("q4");
    expect(w.kept.q3).toBe("");
  });

  it("枝を変えると、前の枝の回答は提出内容から消える", () => {
    // 2 人で申し込んで q3 に答えた後、5 人に直した
    const answers = { q1: "yes", q2: "5", q3: "犬が1匹います" };
    const w = walk(def, answers);
    expect(w.path.map((q) => q.id)).toEqual(["q1", "q2", "q4"]);
    expect(w.kept).toEqual({ q1: "yes", q2: "5" });
    expect(w.stale).toEqual(["q3"]);
  });

  it("経路から外れた回答は、分岐の判定にも使われない", () => {
    // q1 を「利用しない」に戻したのに q2 の値が残っている状態。
    // q2 の値が見えてしまうと q4 まで進んでしまう
    const w = walk(def, { q1: "no", q2: "9", q3: "x" });
    expect(w.next).toBeNull();
    expect(w.kept).toEqual({ q1: "no" });
    expect(w.stale.sort()).toEqual(["q2", "q3"]);
  });
});

describe("back", () => {
  it("最後の回答を 1 つ取り消す", () => {
    expect(back(def, { q1: "yes", q2: "2" })).toEqual({ q1: "yes" });
  });

  it("何も答えていなければ何も起きない", () => {
    expect(back(def, {})).toEqual({});
  });

  it("経路から外れた回答を「最後の回答」と間違えない", () => {
    // q2 を 5 に直した時点で q3 は経路外。ここで戻るなら、取り消すのは経路上の q2
    const after = back(def, { q1: "yes", q2: "5", q3: "犬が1匹います" });
    expect(after).toEqual({ q1: "yes", q3: "犬が1匹います" });
    // 次に聞くのは q2。q3 はまだ辿り着ける質問なので、打ち直させない
    const w = walk(def, after);
    expect(w.next?.id).toBe("q2");
    expect(w.path.map((q) => q.id)).toEqual(["q1", "q2"]);
    expect(w.kept.q3).toBe("犬が1匹います");
    expect(w.stale).toEqual([]);
    // 5 人に直すと q3 には辿り着かなくなるので、そのとき捨てられる
    expect(walk(def, { ...after, q2: "5" }).stale).toEqual(["q3"]);
  });

  it("確認画面から戻ると、最後に答えた質問に戻る", () => {
    const after = back(def, { q1: "yes", q2: "5", q4: "なし" });
    expect(after).toEqual({ q1: "yes", q2: "5" });
    expect(walk(def, after).next?.id).toBe("q4");
  });
});

describe("problems", () => {
  const parse = (questions: unknown[]) =>
    surveyDef.parse({
      id: "s",
      label: "s",
      dataset: "d",
      idColumn: "id",
      userColumn: "u",
      questions,
    });

  it("正しい定義では何も出ない", () => {
    expect(problems(def)).toEqual([]);
  });

  it("宛先の切れた分岐を見つける", () => {
    const d = parse([
      { id: "a", column: "a", label: "a", next: [{ when: [{ attribute: "a" }], to: "zzz" }] },
    ]);
    expect(problems(d)).toEqual(["分岐の宛先が見つかりません: a → zzz"]);
  });

  it("前に戻る分岐を見つける（循環を作れないようにする）", () => {
    const d = parse([
      { id: "a", column: "a", label: "a" },
      { id: "b", column: "b", label: "b", next: [{ when: [{ attribute: "a" }], to: "a" }] },
    ]);
    expect(problems(d)).toEqual(["分岐が前に戻っています: b → a"]);
  });

  it("まだ聞いていない質問で分岐しているのを見つける", () => {
    const d = parse([
      { id: "a", column: "a", label: "a", next: [{ when: [{ attribute: "b" }], to: "b" }] },
      { id: "b", column: "b", label: "b" },
    ]);
    expect(problems(d)).toEqual(["まだ聞いていない質問で分岐しています: a → b"]);
  });

  it("id の重複を見つける", () => {
    const d = parse([
      { id: "a", column: "a", label: "a" },
      { id: "a", column: "a2", label: "a2" },
    ]);
    expect(problems(d)).toContain("質問の id が重複しています: a");
  });
});

describe("壊れた定義でも止まる", () => {
  it("循環していても walk は返ってくる", () => {
    // problems() が弾く形だが、既に保存されている定義で無限に回らないことを確かめる
    const broken = surveyDef.parse({
      id: "s",
      label: "s",
      dataset: "d",
      idColumn: "id",
      userColumn: "u",
      questions: [
        { id: "a", column: "a", label: "a", next: [{ when: [{ attribute: "a" }], to: "b" }] },
        { id: "b", column: "b", label: "b", next: [{ when: [{ attribute: "b" }], to: "a" }] },
      ],
    });
    const w = walk(broken, { a: "1", b: "2" });
    expect(w.path.map((q) => q.id)).toEqual(["a", "b"]);
    expect(w.next).toBeNull();
  });
});

describe("新しい回答の種類の検査", () => {
  const parse = (questions: unknown[]) =>
    surveyDef.parse({
      id: "s",
      label: "s",
      dataset: "d",
      idColumn: "id",
      userColumn: "u",
      questions,
    });

  it("複数選択の値に区切り文字は使えない", () => {
    const d = parse([
      {
        id: "a",
        column: "a",
        label: "a",
        input: "multiselect",
        options: [{ value: "x;y", label: "x" }],
      },
    ]);
    expect(problems(d)[0]).toContain("選択肢の値に ; は使えません");
  });

  it("住所の列は位置情報の質問にしか置けない", () => {
    const d = parse([
      { id: "a", column: "a", label: "a", input: "text", addressColumn: "addr" },
    ]);
    expect(problems(d)).toContain("住所の列は位置情報の質問にしか置けません: a");
  });

  it("位置情報なら住所の列を置ける", () => {
    const d = parse([
      { id: "a", column: "a", label: "a", input: "location", addressColumn: "addr" },
    ]);
    expect(problems(d)).toEqual([]);
  });
});

describe("派生の回答（位置情報の住所など）", () => {
  const d = surveyDef.parse({
    id: "s",
    label: "s",
    dataset: "d",
    idColumn: "id",
    userColumn: "u",
    questions: [
      { id: "where", column: "pos", label: "場所", input: "location", addressColumn: "addr" },
      { id: "note", column: "note", label: "説明", input: "text", required: true },
    ],
  });

  it("もとの質問が経路上なら、住所も残る", () => {
    const w = walk(d, { where: "35.6,139.7", "where:address": "東京都千代田区" });
    expect(w.kept["where:address"]).toBe("東京都千代田区");
    expect(w.stale).toEqual([]);
    expect(w.next?.id).toBe("note");
  });

  it("もとの質問が辿り着けなくなれば、住所も捨てる", () => {
    // 質問が 1 つも無い定義に対しては、どちらも辿り着けない
    const other = surveyDef.parse({
      id: "s2",
      label: "s",
      dataset: "d",
      idColumn: "id",
      userColumn: "u",
      questions: [{ id: "only", column: "c", label: "c", required: true }],
    });
    const w = walk(other, { only: "x", where: "35.6,139.7", "where:address": "東京都" });
    expect(w.stale.sort()).toEqual(["where", "where:address"]);
  });
});
