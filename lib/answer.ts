import type { SurveyQuestion } from "@/lib/schema";
import type { Choice } from "@/lib/render";

/**
 * 住民が入力した値を、記録できる形に直す（純関数）。
 *
 * 直すのは **書き方** だけ（全角の数字、`2026/1/5` のような日付）。
 * 意味は変えない ―― 「3人くらい」を 3 と読み替えるようなことはしない。
 * 読めないものは読めないと返して、もう一度聞く。
 * システムが辻褄を合わせると、その結果を誰も確かめなくなる。
 */

export type Normalized = { ok: true; value: string } | { ok: false; message: string };

/** 全角の数字・記号を半角に寄せる（LINE では全角で打たれることが多い）。 */
const half = (s: string) => s.normalize("NFKC").trim();

export function normalizeAnswer(
  q: SurveyQuestion,
  raw: string,
  choices?: Choice[],
): Normalized {
  const s = half(raw);
  if (s === "") {
    if (q.required) return { ok: false, message: `${q.label}を入力してください。` };
    return { ok: true, value: "" };
  }

  if (q.input === "number") {
    const n = Number(s.replace(/,/g, ""));
    if (!Number.isFinite(n)) return { ok: false, message: "数字で入力してください。" };
    return { ok: true, value: s.replace(/,/g, "") };
  }

  if (q.input === "date") {
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
    if (!m) return { ok: false, message: "日付は 2026-04-01 の形で入力してください。" };
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const dt = new Date(Date.UTC(y, mo - 1, d));
    // 2026-02-31 のような存在しない日付は、Date が勝手に繰り上げる。
    // 繰り上がったかどうかで弾く（勝手に 3/3 として記録しない）
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d)
      return { ok: false, message: "その日付は存在しません。" };
    const p = (v: number) => String(v).padStart(2, "0");
    return { ok: true, value: `${y}-${p(mo)}-${p(d)}` };
  }

  if (q.input === "select") {
    const list = choices ?? q.options;
    // ボタンを押さずに選択肢の文字を打つ人がいる。見出しでも受け取る
    const hit = list.find((c) => c.value === s) ?? list.find((c) => half(c.label) === s);
    if (!hit)
      return {
        ok: false,
        message: "下の選択肢から選んでください。",
      };
    return { ok: true, value: hit.value };
  }

  if (q.input === "time") {
    const m = /^(\d{1,2}):(\d{2})$/.exec(s);
    const h = m ? Number(m[1]) : -1;
    const mi = m ? Number(m[2]) : -1;
    if (!m || h > 23 || mi > 59)
      return { ok: false, message: "時刻は 14:30 の形で入力してください。" };
    return { ok: true, value: `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}` };
  }

  if (q.input === "datetime") {
    const m = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})[T ](\d{1,2}:\d{2})$/.exec(s);
    if (!m) return { ok: false, message: "日時は 2026-04-01 14:30 の形で入力してください。" };
    const d = normalizeAnswer({ ...q, input: "date" }, m[1]);
    const t = normalizeAnswer({ ...q, input: "time" }, m[2]);
    if (!d.ok) return d;
    if (!t.ok) return t;
    return { ok: true, value: `${d.value}T${t.value}` };
  }

  if (q.input === "multiselect")
    return { ok: false, message: "下の選択肢から選んでください（複数選べます）。" };

  if (q.input === "location")
    return { ok: false, message: "下のボタンから位置情報を送ってください。" };

  if (q.input === "image") return { ok: false, message: "写真を送ってください。" };

  return { ok: true, value: s };
}
