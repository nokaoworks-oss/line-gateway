import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { surveyDef, type SurveyDef } from "@/lib/schema";
import type { LineEvent } from "@/lib/events";

/**
 * 住民との往復を、**実際に書かれた行で**確かめる。
 *
 *  - 受付番号の採番
 *  - 枝を変えたとき、記録される行に前の枝の列が **入らない** こと
 *  - 枠が先に取られたとき、その質問だけ聞き直されること
 * どれも住民が提出したあとには直せないので、性質として書き下しておく。
 *
 * 書き込み先（基盤）は代役（`lib/platform.fake.ts`）。向こうの SQL と排他は
 * 基盤側のテストが本物の DuckDB に当てて確かめている ――
 * **ここが緑でも「同じ枠を 2 人に渡さない」の証明にはならない**。
 * 会話の状態（SQLite）はこちらの持ち物なので本物を使う。
 */

const dir = path.join(os.tmpdir(), `line-gateway-${Date.now()}`);
process.env.DATA_DIR = dir;

const def: SurveyDef = surveyDef.parse({
  id: "shelter",
  label: "避難所の利用について",
  dataset: "placeholder", // beforeAll で実際の id を入れる
  idColumn: "receipt",
  userColumn: "line_user",
  answeredAtColumn: "answered_at",
  receiptPrefix: "S",
  review: false,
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
      next: [{ when: [{ attribute: "q1", op: "eq", value: "no" }] }],
    },
    {
      id: "q2",
      column: "people",
      label: "何人で避難しますか",
      input: "number",
      required: true,
      next: [{ when: [{ attribute: "q2", op: "gte", value: "5" }], to: "q4" }],
    },
    { id: "q3", column: "pet", label: "ペットはいますか", input: "text", required: true },
    { id: "q4", column: "note", label: "その他ご要望", input: "text", required: true },
  ],
});

// アンケートの定義だけ差し替える（他の読み込みは本物のまま＝締めの判定なども通る）
/**
 * 予約。アンケートに `unique` を宣言しただけで、専用の仕組みは何も足していない。
 * 二重予約を防ぐ手段を 2 つ持たないための作りなので、ここが効くことを確かめる。
 */
const booking: SurveyDef = surveyDef.parse({
  id: "soudan",
  label: "相談の予約",
  dataset: "placeholder",
  idColumn: "receipt",
  userColumn: "line_user",
  receiptPrefix: "B",
  review: false,
  unique: ["slot"],
  questions: [
    {
      id: "slot",
      column: "slot",
      label: "ご希望の時間を選んでください",
      input: "select",
      required: true,
      options: [
        { value: "2026-12-01T10:00", label: "12/1 10:00" },
        { value: "2026-12-01T11:00", label: "12/1 11:00" },
      ],
    },
    { id: "name", column: "applicant", label: "お名前", input: "text", required: true },
  ],
});

/**
 * 通報。複数選択と位置情報を 1 本で確かめる。
 * どちらも「1 回の操作で確定しない」種類なので、実データに当てて確かめる値がある。
 */
const report: SurveyDef = surveyDef.parse({
  id: "report",
  label: "道路の通報",
  dataset: "placeholder",
  idColumn: "receipt",
  userColumn: "line_user",
  receiptPrefix: "T",
  review: false,
  questions: [
    {
      id: "kinds",
      column: "kinds",
      label: "何が起きていますか（複数選べます）",
      input: "multiselect",
      required: true,
      options: [
        { value: "hole", label: "陥没" },
        { value: "light", label: "街灯の故障" },
        { value: "tree", label: "倒木" },
      ],
    },
    {
      id: "where",
      column: "pos",
      label: "場所を教えてください",
      input: "location",
      required: true,
      addressColumn: "addr",
    },
  ],
});

vi.mock("@/lib/defs", () => ({
  loadLineDefs: async () => ({ surveys: [def, booking, report], broadcasts: [] }),
}));
vi.mock("@/lib/platform", () => import("./platform.fake"));

const platform = await import("./platform.fake");
const { handle } = await import("./handle");
const { getThread, closeStore } = await import("./store");

afterAll(async () => {
  closeStore();
  await fs.rm(dir, { recursive: true, force: true });
});

beforeAll(() => {
  def.dataset = platform.registerFakeDataset({
    name: "避難所の利用",
    columns: ["receipt", "line_user", "answered_at", "needs", "people", "pet", "note"],
  });
  booking.dataset = platform.registerFakeDataset({
    name: "相談の予約",
    columns: ["receipt", "line_user", "slot", "applicant"],
  });
  report.dataset = platform.registerFakeDataset({
    name: "道路の通報",
    columns: ["receipt", "line_user", "kinds", "pos", "addr"],
  });
});

const textEvent = (userId: string, t: string): LineEvent => ({
  kind: "text",
  userId,
  replyToken: "rt",
  text: t,
  eventId: `ev-${Math.random()}`,
});

const postbackEvent = (userId: string, data: string): LineEvent => ({
  kind: "postback",
  userId,
  replyToken: "rt",
  data,
  eventId: `ev-${Math.random()}`,
});

const said = (messages: { text: string }[]) => messages.map((m) => m.text).join("\n");

async function rows(): Promise<Record<string, unknown>[]> {
  return platform.fakeRows(def.dataset);
}

describe("アンケートの往復", () => {
  it("名前を送ると最初の質問を返す", async () => {
    const out = await handle(textEvent("U1", "避難所の利用について"));
    expect(said(out)).toContain("避難所を利用しますか");
    const labels = out[out.length - 1].quickReply?.items.map((i) => i.action.label);
    expect(labels).toContain("利用する");
  });

  it("知らない言葉には手続きの一覧を返す", async () => {
    const out = await handle(textEvent("U9", "こんにちは"));
    expect(said(out)).toContain("避難所の利用について");
  });

  it("選択肢を押すと次の質問へ進む", async () => {
    const out = await handle(postbackEvent("U1", "k=answer&s=shelter&q=q1&v=yes"));
    expect(said(out)).toContain("何人で避難しますか");
  });

  it("数字でない答えは聞き直す（勝手に読み替えない）", async () => {
    const out = await handle(textEvent("U1", "たくさん"));
    expect(said(out)).toContain("数字で入力してください");
    expect(said(out)).toContain("何人で避難しますか");
  });

  it("条件に当たると質問を飛ばす", async () => {
    const out = await handle(textEvent("U1", "５")); // 全角でも通る
    expect(said(out)).toContain("その他ご要望");
    expect(said(out)).not.toContain("ペット");
  });

  it("最後まで答えると 1 行書かれ、受付番号が返る", async () => {
    const out = await handle(textEvent("U1", "車椅子を使います"));
    expect(said(out)).toContain("受付番号: S0001");
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      receipt: "S0001",
      line_user: "U1",
      needs: "yes",
      people: "5",
      note: "車椅子を使います",
    });
    // 進行中の会話は残さない
    expect(await getThread("U1")).toBeNull();
  });

  it("飛ばした質問の列は空のまま（前の枝の値が入らない）", async () => {
    const all = await rows();
    expect(String(all[0].pet ?? "")).toBe("");
  });

  it("受付番号は続きの番号になる", async () => {
    await handle(textEvent("U2", "避難所の利用について"));
    await handle(postbackEvent("U2", "k=answer&s=shelter&q=q1&v=no"));
    const all = await rows();
    expect(all.map((r) => r.receipt)).toEqual(["S0001", "S0002"]);
    // 「利用しない」で打ち切られた人の行には、以降の列が入らない
    const second = all.find((r) => r.receipt === "S0002");
    expect(String(second?.people ?? "")).toBe("");
  });
});

describe("枝を変えたとき", () => {
  it("前の枝で答えた内容は提出されない", async () => {
    await handle(textEvent("U3", "避難所の利用について"));
    await handle(postbackEvent("U3", "k=answer&s=shelter&q=q1&v=yes"));
    await handle(textEvent("U3", "2")); // 2 人 → q3（ペット）を聞かれる
    await handle(textEvent("U3", "犬が1匹います"));
    // ここで「戻る」を押して人数を 5 人に直す
    await handle(postbackEvent("U3", "k=back&s=shelter"));
    await handle(postbackEvent("U3", "k=back&s=shelter"));
    const asked = await handle(textEvent("U3", "5"));
    expect(said(asked)).toContain("その他ご要望");
    await handle(textEvent("U3", "特にありません"));

    const row = (await rows()).find((r) => r.line_user === "U3");
    expect(row).toMatchObject({ people: "5", note: "特にありません" });
    // ペットの回答は経路から外れたので、行に残らない
    expect(String(row?.pet ?? "")).toBe("");
  });
});

describe("中断", () => {
  it("やめると途中の回答を預かり続けない", async () => {
    await handle(textEvent("U4", "避難所の利用について"));
    await handle(postbackEvent("U4", "k=answer&s=shelter&q=q1&v=yes"));
    expect(await getThread("U4")).not.toBeNull();
    await handle(postbackEvent("U4", "k=cancel&s=shelter"));
    expect(await getThread("U4")).toBeNull();
  });

  it("ブロックされたら途中の回答を消す", async () => {
    await handle(textEvent("U5", "避難所の利用について"));
    await handle({ kind: "unfollow", userId: "U5", eventId: "ev-unfollow" });
    expect(await getThread("U5")).toBeNull();
  });
});

describe("同じイベントが 2 回届いても", () => {
  it("重複の印で 2 件目を止める", async () => {
    const { markSeen } = await import("./store");
    expect(await markSeen("same-event")).toBe(true);
    expect(await markSeen("same-event")).toBe(false);
  });
});

describe("前の質問のボタンを押し直しても", () => {
  it("別の質問の回答として記録しない", async () => {
    await handle(textEvent("U6", "避難所の利用について"));
    await handle(postbackEvent("U6", "k=answer&s=shelter&q=q1&v=yes"));
    // いま聞かれているのは q2（人数）。q1 のボタンをもう一度押す
    const out = await handle(postbackEvent("U6", "k=answer&s=shelter&q=q1&v=no"));
    expect(said(out)).toContain("何人で避難しますか");
    const t = await getThread("U6");
    expect(t?.answers.q1).toBe("yes");
  });
});

describe("予約（同じ枠を 2 人に渡さない）", () => {
  const bookingRows = async () => platform.fakeRows(booking.dataset);

  it("先に取った人は予約できる", async () => {
    await handle(textEvent("B1", "相談の予約"));
    await handle(postbackEvent("B1", "k=answer&s=soudan&q=slot&v=2026-12-01T10:00"));
    const out = await handle(textEvent("B1", "田中"));
    expect(said(out)).toContain("受付番号: B0001");
  });

  it("後の人は同じ枠を取れず、その質問だけ聞き直される", async () => {
    await handle(textEvent("B2", "相談の予約"));
    await handle(postbackEvent("B2", "k=answer&s=soudan&q=slot&v=2026-12-01T10:00"));
    const out = await handle(textEvent("B2", "鈴木"));
    expect(said(out)).toContain("先に埋まりました");
    expect(said(out)).toContain("ご希望の時間");
    // 名前は打ち直させない
    const t = await getThread("B2");
    expect(t?.answers.name).toBe("鈴木");
    expect(t?.answers.slot).toBeUndefined();
  });

  it("別の枠なら取れる", async () => {
    const out = await handle(postbackEvent("B2", "k=answer&s=soudan&q=slot&v=2026-12-01T11:00"));
    expect(said(out)).toContain("受付番号: B0002");
    const all = await bookingRows();
    expect(all.map((r) => r.slot).sort()).toEqual(["2026-12-01T10:00", "2026-12-01T11:00"]);
    expect(all).toHaveLength(2);
  });
});

describe("複数選択と位置情報", () => {
  const reportRows = async () => platform.fakeRows(report.dataset);

  it("選んでも、選び終わるまでは次に進まない", async () => {
    await handle(textEvent("R1", "道路の通報"));
    const after1 = await handle(postbackEvent("R1", "k=pick&s=report&q=kinds&v=hole"));
    // 出し直しは短く。質問文を毎回繰り返すとトークが埋まる
    expect(said(after1)).toBe("選択中: 陥没");
    const t = await getThread("R1");
    expect(t?.picking).toEqual({ question: "kinds", values: ["hole"] });
    expect(t?.answers.kinds).toBeUndefined();
  });

  it("同じものをもう一度押すと外れる", async () => {
    await handle(postbackEvent("R1", "k=pick&s=report&q=kinds&v=tree"));
    expect((await getThread("R1"))?.picking?.values).toEqual(["hole", "tree"]);
    await handle(postbackEvent("R1", "k=pick&s=report&q=kinds&v=hole"));
    expect((await getThread("R1"))?.picking?.values).toEqual(["tree"]);
  });

  it("選び終わると 1 セルにまとめて記録され、次へ進む", async () => {
    await handle(postbackEvent("R1", "k=pick&s=report&q=kinds&v=light"));
    const out = await handle(postbackEvent("R1", "k=done&s=report&q=kinds"));
    expect(said(out)).toContain("場所を教えてください");
    const t = await getThread("R1");
    expect(t?.answers.kinds).toBe("tree;light");
    // 選び終わったら途中の値は預からない
    expect(t?.picking).toBeNull();
  });

  it("必須の質問で何も選ばずに終えようとしたら聞き直す", async () => {
    await handle(textEvent("R2", "道路の通報"));
    const out = await handle(postbackEvent("R2", "k=done&s=report&q=kinds"));
    expect(said(out)).toContain("1 つ以上選んでください");
    expect((await getThread("R2"))?.answers.kinds).toBeUndefined();
  });

  it("位置情報は座標と住所を別の列に入れる", async () => {
    const out = await handle({
      kind: "location",
      userId: "R1",
      replyToken: "rt",
      latitude: 35.6895,
      longitude: 139.6917,
      address: "東京都新宿区西新宿2-8-1",
      eventId: "ev-loc",
    });
    expect(said(out)).toContain("受付番号: T0001");
    const row = (await reportRows()).find((x) => x.line_user === "R1");
    expect(row).toMatchObject({
      kinds: "tree;light",
      pos: "35.6895,139.6917",
      addr: "東京都新宿区西新宿2-8-1",
    });
  });

  it("位置情報の質問に文字で答えたら、送り方を教えて聞き直す", async () => {
    await handle(textEvent("R3", "道路の通報"));
    await handle(postbackEvent("R3", "k=pick&s=report&q=kinds&v=hole"));
    await handle(postbackEvent("R3", "k=done&s=report&q=kinds"));
    const out = await handle(textEvent("R3", "駅前のあたり"));
    expect(said(out)).toContain("下のボタンから位置情報を送ってください");
    expect(said(out)).toContain("場所を教えてください");
  });
});
