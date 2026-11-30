import type { Condition } from "@/lib/condition";
import { matches } from "@/lib/condition";

/**
 * 基盤（FDE_moc）の代役。**テストからしか使わない。**
 *
 * 置いてある理由: この窓口のテストで確かめたいのは「住民との往復」であって、
 * 向こうの SQL ではない。HTTP の相手を立てずに、同じ契約（`lib/platform.ts` の
 * 入出力の形）で応答するものを置き、会話の性質を実際に書かれた行で確かめる。
 *
 * **ここが緑でも「同じ枠を 2 人に渡さない」が守られている証明にはならない。**
 * あの保証は判定と書き込みが 1 つのトランザクションに収まっていることに依っており、
 * それは基盤側のテスト（`lib/datasets/append.test.ts` と
 * `app/api/service/service.test.ts`、どちらも本物の DuckDB に当てている）が受け持つ。
 * ここは「断られたときに窓口がどう振る舞うか」だけを見る。
 */

type Row = Record<string, string>;
type Dataset = { id: string; name: string; columns: string[]; derived: boolean; rows: Row[] };

const sets = new Map<string, Dataset>();
let seq = 0;

/** テスト用の入れ物を作る。 */
export function registerFakeDataset(input: {
  name: string;
  columns: string[];
  derived?: boolean;
  rows?: Row[];
}): string {
  const id = `ds_fake${(seq += 1)}`;
  sets.set(id, {
    id,
    name: input.name,
    columns: input.columns,
    derived: input.derived ?? false,
    rows: input.rows ? [...input.rows] : [],
  });
  return id;
}

/** 書かれた行を見る。 */
export function fakeRows(dataset: string): Row[] {
  return [...(sets.get(dataset)?.rows ?? [])];
}

export function resetFakePlatform(): void {
  sets.clear();
  seq = 0;
}

/* ── ここから下は `lib/platform.ts` と同じ形で応える ───────── */

export function isPlatformConfigured(): boolean {
  return true;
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

export type PlatformDataset = {
  id: string;
  name: string;
  columns: string[];
  rowCount: number;
  derived: boolean;
};

export async function listDatasets(): Promise<PlatformDataset[]> {
  return [...sets.values()].map((d) => ({
    id: d.id,
    name: d.name,
    columns: d.columns,
    rowCount: d.rows.length,
    derived: d.derived,
  }));
}

function need(dataset: string): Dataset {
  const d = sets.get(dataset);
  if (!d) throw new PlatformError(404, `データセットがありません: ${dataset}`);
  return d;
}

function filtered(d: Dataset, where: readonly Condition[]): Row[] {
  return d.rows.filter((r) => matches(r, where));
}

export async function distinctOptions(
  dataset: string,
  valueColumn: string,
  labelColumn: string,
  where: readonly Condition[] = [],
): Promise<{ value: string; label: string }[]> {
  const d = need(dataset);
  const seen = new Set<string>();
  const out: { value: string; label: string }[] = [];
  for (const r of filtered(d, where)) {
    const value = String(r[valueColumn] ?? "");
    if (value === "" || seen.has(value)) continue;
    seen.add(value);
    out.push({ value, label: String(r[labelColumn] ?? value) });
  }
  return out;
}

export async function distinctValues(
  dataset: string,
  column: string,
  where: readonly Condition[] = [],
): Promise<string[]> {
  const d = need(dataset);
  if (!d.columns.includes(column))
    throw new PlatformError(422, `列がありません: ${column}`);
  return [
    ...new Set(filtered(d, where).map((r) => String(r[column] ?? "")).filter((v) => v !== "")),
  ];
}

export type AppendResult =
  | { ok: true; key?: string }
  | { ok: false; taken: string }
  | { ok: false; error: string };

export async function appendRow(input: {
  dataset: string;
  row: Row;
  key?: { column: string; prefix: string };
  unique?: string[];
}): Promise<AppendResult> {
  const d = sets.get(input.dataset);
  if (!d) return { ok: false, error: `データセットがありません: ${input.dataset}` };
  if (d.derived) return { ok: false, error: "計算で作られたデータセットには書けません" };
  const unknown = Object.keys(input.row).filter((c) => !d.columns.includes(c));
  if (unknown.length) return { ok: false, error: `列がありません: ${unknown.join(", ")}` };

  for (const col of input.unique ?? []) {
    if (!d.columns.includes(col)) return { ok: false, error: `列がありません: ${col}` };
    const v = String(input.row[col] ?? "");
    if (v !== "" && d.rows.some((r) => String(r[col] ?? "") === v))
      return { ok: false, taken: col };
  }

  const row = { ...input.row };
  let key: string | undefined;
  if (input.key) {
    const max = d.rows.reduce((m, r) => {
      const s = String(r[input.key!.column] ?? "");
      const n = s.startsWith(input.key!.prefix) ? Number(s.slice(input.key!.prefix.length)) : NaN;
      return Number.isFinite(n) ? Math.max(m, n) : m;
    }, 0);
    key = `${input.key.prefix}${String(max + 1).padStart(4, "0")}`;
    row[input.key.column] = key;
  }
  // 宣言された列は必ず埋める（本物も列の無い行を作らない）
  for (const c of d.columns) if (!(c in row)) row[c] = "";
  d.rows.push(row);
  return key ? { ok: true, key } : { ok: true };
}
