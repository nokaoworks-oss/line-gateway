import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { broadcastDef } from "@/lib/schema";
import type { LineMessage } from "@/lib/render";

/**
 * 一斉送信。
 *
 * 送信は取り消せないので、守りたいのは次の 3 つ。
 *  - 同じ人に 2 回届かない（重複の畳み込みと、再実行のときの鍵）
 *  - 届かなかったことが記録に残る（「全員に送った」で済ませない）
 *  - 宛先に混ざった壊れた ID を数に入れない
 */

const dir = path.join(os.tmpdir(), `line-gateway-bc-${Date.now()}`);
process.env.DATA_DIR = dir;

// 宛先の元は基盤にある。代役を立てて、絞り込みと畳み込みの結果だけを見る
vi.mock("@/lib/platform", () => import("./platform.fake"));

const platform = await import("./platform.fake");
const bc = await import("./broadcast");

afterAll(async () => {
  const { closeStore } = await import("./store");
  closeStore();
  await fs.rm(dir, { recursive: true, force: true });
});

const U = (n: number) => `U${String(n).padStart(32, "0")}`;

let dataset = "";

beforeAll(() => {
  dataset = platform.registerFakeDataset({
    name: "避難所の回答",
    columns: ["receipt", "line_user", "area"],
    rows: [
      { receipt: "S0001", line_user: U(1), area: "中央" },
      { receipt: "S0002", line_user: U(2), area: "中央" },
      // 同じ人が 2 回答えている（1 通にまとめる）
      { receipt: "S0003", line_user: U(1), area: "中央" },
      { receipt: "S0004", line_user: U(3), area: "港" },
      // 形の違う ID（手入力・移行の残骸）
      { receipt: "S0005", line_user: "だれか", area: "中央" },
      { receipt: "S0006", line_user: "", area: "中央" },
    ],
  });
});

const def = (over: Record<string, unknown> = {}) =>
  broadcastDef.parse({
    id: "shelter-notice",
    label: "避難所のお知らせ",
    dataset,
    userColumn: "line_user",
    ...over,
  });

describe("chunk", () => {
  it("上限ごとに分ける", () => {
    expect(bc.chunk(["a", "b", "c"], 2)).toEqual([["a", "b"], ["c"]]);
  });

  it("空なら組は作らない（送らない）", () => {
    expect(bc.chunk([], 2)).toEqual([]);
  });

  it("500 件までは 1 組", () => {
    const ids = Array.from({ length: 500 }, (_, i) => `u${i}`);
    expect(bc.chunk(ids)).toHaveLength(1);
    expect(bc.chunk([...ids, "u500"])).toHaveLength(2);
  });
});

describe("retryKeyFor", () => {
  it("同じ実行・同じ組なら同じ鍵（再実行で二重に届かない）", () => {
    expect(bc.retryKeyFor("bc_abc", 0)).toBe(bc.retryKeyFor("bc_abc", 0));
  });

  it("組が違えば別の鍵", () => {
    expect(bc.retryKeyFor("bc_abc", 0)).not.toBe(bc.retryKeyFor("bc_abc", 1));
  });

  it("UUID の形になっている（LINE の要求）", () => {
    expect(bc.retryKeyFor("bc_abc", 0)).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  });
});

describe("audienceOf", () => {
  it("重複を畳み、壊れた ID を外す", async () => {
    const a = await bc.audienceOf(def());
    expect(a.ids.sort()).toEqual([U(1), U(2), U(3)].sort());
  });

  it("条件で絞れる", async () => {
    const a = await bc.audienceOf(def({ where: [{ attribute: "area", value: "港" }] }));
    expect(a.ids).toEqual([U(3)]);
  });

  it("宛先が無いデータセットは理由を返す（空で黙らない）", async () => {
    const a = await bc.audienceOf(def({ dataset: "ds_nope" }));
    expect(a.ids).toEqual([]);
    expect(a.problem).toBeTruthy();
  });

  it("列名が違えば理由を返す", async () => {
    const a = await bc.audienceOf(def({ userColumn: "no_such_column" }));
    expect(a.ids).toEqual([]);
    expect(a.problem).toContain("列がありません");
  });
});

describe("runBroadcast", () => {
  it("宛先の数だけ送り、記録を残す", async () => {
    const calls: { to: string[]; key?: string; messages: LineMessage[] }[] = [];
    const run = await bc.runBroadcast(def(), "明日の説明会は中止です。", {
      sender: async (to, messages, retryKey) => {
        calls.push({ to, key: retryKey, messages });
        return { ok: true };
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].to.sort()).toEqual([U(1), U(2), U(3)].sort());
    expect(calls[0].messages[0].text).toBe("明日の説明会は中止です。");
    expect(calls[0].key).toBeTruthy();
    expect(run).toMatchObject({ total: 3, sent: 3, failed: 0 });
  });

  it("届かなかった組は失敗として残る", async () => {
    const run = await bc.runBroadcast(def(), "お知らせ", {
      sender: async () => ({ ok: false, status: 429, detail: "Too Many Requests" }),
    });
    expect(run).toMatchObject({ total: 3, sent: 0, failed: 3 });
    expect(run.detail).toContain("429");
  });

  it("宛先が引けなければ送らずに理由を残す", async () => {
    let called = false;
    const run = await bc.runBroadcast(def({ dataset: "ds_nope" }), "お知らせ", {
      sender: async () => {
        called = true;
        return { ok: true };
      },
    });
    expect(called).toBe(false);
    expect(run.total).toBe(0);
    expect(run.detail).toBeTruthy();
  });

  it("記録は新しい順に読める", async () => {
    const runs = await bc.listRuns();
    expect(runs.length).toBeGreaterThanOrEqual(3);
    expect(runs[0].startedAt >= runs[1].startedAt).toBe(true);
    expect(runs.some((r) => r.text === "明日の説明会は中止です。")).toBe(true);
  });
});
