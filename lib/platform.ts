import { z } from "zod";
import type { Condition } from "./condition";

/**
 * 基盤（FDE_moc）との通信（server 専用）。
 *
 * この窓口は台帳を持たない。住民の回答は基盤のデータセットに入り、
 * そこで業務アプリ・帳票・パイプライン・検証ルールの対象になる。
 * つまり **ここは「聞いて、渡す」までが仕事**で、持ち物は会話の途中だけ。
 *
 * 基盤の DB を直接触らないのは、実測した制約による ――
 * DuckDB のファイルは、基盤が掴んでいる間は別プロセスから開けない
 * （読み取り専用でも不可）。なので必ず API 越しにする。
 *
 * 合言葉は環境変数に置く。**未設定なら何も呼べない**（黙って動くより、動かないほうが直る）。
 */

const base = () => (process.env.PLATFORM_URL ?? "").replace(/\/+$/, "");
const token = () => process.env.PLATFORM_TOKEN ?? "";

/** 向こうが詰まったときに、こちらの要求をいつまでも抱えないため。 */
const FETCH_MS = 15_000;

export function isPlatformConfigured(): boolean {
  return base() !== "" && token() !== "";
}

export class PlatformError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PlatformError";
  }
}

/** 1 回だけ呼ぶ。状態と本文をそのまま返す（判断は呼ぶ側）。 */
async function request(
  path: string,
  body?: unknown,
): Promise<{ status: number; data: unknown }> {
  if (!isPlatformConfigured())
    throw new PlatformError(
      0,
      "基盤の接続先が設定されていません（PLATFORM_URL / PLATFORM_TOKEN）",
    );
  let res: Response;
  try {
    res = await fetch(`${base()}/api/service/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${token()}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(FETCH_MS),
    });
  } catch (e) {
    throw new PlatformError(0, e instanceof Error ? e.message : "基盤に繋がりません");
  }
  return { status: res.status, data: await res.json().catch(() => null) };
}

/** 成功しなければ投げる。読み取り系はこちらを使う。 */
async function call(path: string, body?: unknown): Promise<unknown> {
  const { status, data } = await request(path, body);
  if (status >= 200 && status < 300) return data;
  const msg =
    (data && typeof data === "object" && "error" in data
      ? String((data as { error: unknown }).error)
      : "") || `基盤が受け付けませんでした (${status})`;
  throw new PlatformError(status, msg);
}

/* ── 入れ物の一覧 ───────────────────────────────────────── */

const datasetsShape = z.object({
  datasets: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      columns: z.array(z.string()),
      rowCount: z.number(),
      derived: z.boolean(),
    }),
  ),
});
export type PlatformDataset = z.infer<typeof datasetsShape>["datasets"][number];

/** 書き込み先の候補と、その列。定義の検証（lib/check.ts）に使う。 */
export async function listDatasets(): Promise<PlatformDataset[]> {
  return datasetsShape.parse(await call("datasets")).datasets;
}

/* ── 選択肢 ─────────────────────────────────────────────── */

const choicesShape = z.object({
  choices: z.array(z.object({ value: z.string(), label: z.string() })),
});

/** マスタから選択肢を引く（絞り込みは基盤と同じ `condition`）。 */
export async function distinctOptions(
  dataset: string,
  valueColumn: string,
  labelColumn: string,
  where: readonly Condition[] = [],
): Promise<{ value: string; label: string }[]> {
  const d = await call("options", { dataset, valueColumn, labelColumn, where });
  return choicesShape.parse(d).choices;
}

/* ── 値の取り出し ───────────────────────────────────────── */

const valuesShape = z.object({ values: z.array(z.string()) });

/** 1 列の値を重複なしで取る。一斉送信の宛先と「1 人 1 回」の判定に使う。 */
export async function distinctValues(
  dataset: string,
  column: string,
  where: readonly Condition[] = [],
): Promise<string[]> {
  const d = await call("values", { dataset, column, where });
  return valuesShape.parse(d).values;
}

/* ── 行を足す ───────────────────────────────────────────── */

export type AppendResult =
  | { ok: true; key?: string }
  | { ok: false; taken: string }
  | { ok: false; error: string };

/**
 * 採番と「2 人に渡さない列」を守って 1 行足す。
 *
 * **確かめてから書く、という 2 回の呼び出しにしてはいけない。**
 * 分けると、同時に押した 2 人が両方「空いている」と見てから両方書き込む。
 * 判定と書き込みは基盤の 1 本の中（同じトランザクション）で行われる。
 */
export async function appendRow(input: {
  dataset: string;
  row: Record<string, string>;
  key?: { column: string; prefix: string };
  unique?: string[];
}): Promise<AppendResult> {
  // **1 回しか呼ばない。** 失敗したからといって同じ要求を送り直すと、
  // 枠が空いた瞬間に二重に書き込まれる
  let res: { status: number; data: unknown };
  try {
    res = await request("rows", input);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "書き込めません" };
  }
  const d = (res.data ?? {}) as { key?: string; taken?: string; error?: string };
  if (res.status >= 200 && res.status < 300)
    return { ok: true, ...(d.key ? { key: d.key } : {}) };
  // 409＝先に取られた。どの列かを返して、その項目だけ聞き直せるようにする
  if (res.status === 409 && d.taken) return { ok: false, taken: d.taken };
  return { ok: false, error: d.error ?? `書き込めません (${res.status})` };
}
