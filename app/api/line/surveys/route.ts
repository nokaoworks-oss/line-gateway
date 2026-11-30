import { NextResponse } from "next/server";
import { loadLineDefs, setSurvey, deleteSurvey } from "@/lib/defs";
import { surveyDef } from "@/lib/schema";
import { checkLine } from "@/lib/check";
import { distinctOptions, listDatasets } from "@/lib/platform";
import { problems } from "@/lib/survey";
import { withValidation, withRoute } from "@/lib/api";
import type { Choice } from "@/lib/render";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 窓口（アンケート・予約）の定義（職員向け）。
 *
 * マスタ由来の選択肢を **ここで解決して返す**。画面側は LINE での見え方を
 * そのまま描く必要があり、そこでは「選択肢が 13 個を超えるか」で表示が変わる。
 * 解決を画面に任せると、職員が見るプレビューと住民が見る画面が食い違う。
 */
/**
 * 書き込み先に選べるデータセット（基盤から）。
 *
 * 基盤に繋がらなくても画面は開ける ―― 定義の編集はこちらだけで出来るので、
 * ここで落とすと「基盤が落ちている間は窓口の文言も直せない」になる。
 * 繋がらなかったことは `issues` 側に 1 件出るので、黙って消えはしない。
 */
async function writableDatasets() {
  try {
    return (await listDatasets())
      .filter((d) => !d.derived)
      .map((d) => ({ id: d.id, name: d.name, columns: d.columns }));
  } catch {
    return [];
  }
}

async function getRoute() {
  const defs = await loadLineDefs();
  const choices: Record<string, Record<string, Choice[]>> = {};
  const optionErrors: Record<string, Record<string, string>> = {};

  for (const sv of defs.surveys) {
    choices[sv.id] = {};
    optionErrors[sv.id] = {};
    for (const q of sv.questions) {
      if (q.input !== "select") continue;
      if (!q.optionsFrom) {
        choices[sv.id][q.id] = q.options;
        continue;
      }
      try {
        choices[sv.id][q.id] = await distinctOptions(
          q.optionsFrom.dataset,
          q.optionsFrom.valueColumn,
          q.optionsFrom.labelColumn,
          q.optionsFrom.where,
        );
      } catch (e) {
        // 空の選択肢で黙ってプレビューさせない（住民の側では何も選べない状態）
        choices[sv.id][q.id] = q.options;
        optionErrors[sv.id][q.id] =
          e instanceof Error ? e.message : "選択肢を作れませんでした";
      }
    }
  }

  return NextResponse.json({
    surveys: defs.surveys,
    choices,
    optionErrors,
    problems: Object.fromEntries(defs.surveys.map((s) => [s.id, problems(s)])),
    issues: await checkLine(defs),
    datasets: await writableDatasets(),
  });
}

export const POST = withValidation(surveyDef, async (data) => {
  return NextResponse.json({ ok: true, survey: await setSurvey(data) });
});

async function deleteRoute(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });
  await deleteSurvey(id);
  return NextResponse.json({ ok: true });
}

export const GET = withRoute(getRoute);
export const DELETE = withRoute(deleteRoute);
