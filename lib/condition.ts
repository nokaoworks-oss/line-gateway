import { z } from "zod";

/**
 * 条件の語彙（純関数）。
 *
 * **基盤（FDE_moc）と同じ意味**にしてある。分岐の判定はここで行い、
 * データの絞り込みは同じ形を API に渡して向こうの SQL で評価される。
 * 意味がずれると「画面のプレビューでは当たるのに、実際には拾えない」が起きる。
 *
 * 別のサービスなので型を持ち合うことはできない。**契約は API の形**で、
 * 両側がそれぞれ検証する（要件マップとの繋ぎ方と同じ構え）。
 * 向こうを変えるときは、ここも対で直すこと。
 */

export const compareOps = [
  "eq",
  "ne",
  "contains",
  "includes",
  "gt",
  "lt",
  "gte",
  "lte",
  "empty",
  "notEmpty",
] as const;
export type CompareOp = (typeof compareOps)[number];

export const condition = z.object({
  attribute: z.string().min(1),
  op: z.enum(compareOps).default("eq"),
  value: z.string().default(""),
  valueAttribute: z.string().optional(),
});
export type Condition = z.infer<typeof condition>;

/** 条件のつなぎ方。既定は all（すべてに当てはまる）。 */
export const matchMode = z.enum(["all", "any"]).default("all");
export type MatchMode = z.infer<typeof matchMode>;

/**
 * 1 つのセルに複数の値を入れるときの区切り。
 *
 * 選択肢ごとに列を作ると、選択肢が増えるたびに列が増える。
 * **選択肢の値にこの文字を使ってはいけない**（保存時に弾く）。
 */
export const MULTI_SEP = ";";

/** 複数値のセルを値の配列にする（空は除く）。 */
export function multiValues(raw: unknown): string[] {
  return String(raw ?? "")
    .split(MULTI_SEP)
    .map((v) => v.trim())
    .filter((v) => v !== "");
}

/** 大小比較。両方が数値として読めるなら数値で、そうでなければ文字列で比べる。 */
function cmp(a: unknown, b: unknown): number {
  const sa = String(a ?? "").trim();
  const sb = String(b ?? "").trim();
  const na = Number(sa.replace(/,/g, ""));
  const nb = Number(sb.replace(/,/g, ""));
  if (sa !== "" && sb !== "" && Number.isFinite(na) && Number.isFinite(nb))
    return na === nb ? 0 : na < nb ? -1 : 1;
  return sa === sb ? 0 : sa < sb ? -1 : 1;
}

/** 1 つの条件を判定する。 */
export function compare(op: CompareOp, raw: unknown, value: unknown): boolean {
  const s = String(raw ?? "");
  switch (op) {
    case "ne":
      return s !== String(value ?? "");
    case "contains":
      return s.includes(String(value ?? ""));
    case "includes":
      // 複数値のセルに「1 つの値として」入っているか。contains だと
      // 「中央」が「中央区」に当たり、件数が静かにずれる
      return multiValues(s).includes(String(value ?? "").trim());
    case "gt":
      return cmp(raw, value) > 0;
    case "lt":
      return cmp(raw, value) < 0;
    case "gte":
      return cmp(raw, value) >= 0;
    case "lte":
      return cmp(raw, value) <= 0;
    case "empty":
      return s.trim() === "";
    case "notEmpty":
      return s.trim() !== "";
    default:
      return s === String(value ?? "");
  }
}

function matchesOne(attrs: Record<string, unknown>, c: Condition): boolean {
  return compare(
    c.op ?? "eq",
    attrs[c.attribute],
    c.valueAttribute ? attrs[c.valueAttribute] : (c.value ?? ""),
  );
}

/** 条件に当てはまるか。条件が空なら真（絞り込み無し）。 */
export function matches(
  attrs: Record<string, unknown>,
  conditions: readonly Condition[],
  match: MatchMode = "all",
): boolean {
  if (conditions.length === 0) return true;
  return match === "any"
    ? conditions.some((c) => matchesOne(attrs, c))
    : conditions.every((c) => matchesOne(attrs, c));
}

/**
 * 入力欄 1 つ分（基盤の `formField` と同じ形）。
 * 選択肢をマスタから引く指定（`optionsFrom`）も同じ。
 */
export const formField = z.object({
  column: z.string().min(1),
  label: z.string().min(1),
  input: z.enum(["text", "number", "date", "select"]).default("text"),
  optionsFrom: z
    .object({
      dataset: z.string().min(1),
      valueColumn: z.string().min(1),
      labelColumn: z.string().min(1),
      where: z.array(condition).default([]),
    })
    .optional(),
  required: z.boolean().default(false),
});
