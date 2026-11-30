import { walk, type Answers } from "@/lib/survey";
import type { SurveyDef, SurveyQuestion } from "@/lib/schema";

/**
 * 「いま何を出すか」の判断（純関数）。
 *
 * **実機（`lib/line/handle.ts`）と職員向けのプレビュー（`components/line-view.tsx`）が
 * これを共有する。** プレビューが別の判断を持つと、職員が見た流れと住民が見る流れが
 * 食い違う ―― 食い違うプレビューは、無いより悪い（確認したつもりになる）。
 *
 * ここには IO を入れない。選択肢の解決・保存・送信は呼び出し側の仕事で、
 * この関数は「次に聞くか・確認を出すか・受け付けるか」だけを決める。
 */

export type Stage = "asking" | "review";

export type Step =
  | {
      kind: "ask";
      question: SurveyQuestion;
      /** 「前の質問」を出せるか（1 問目では出さない）。 */
      canGoBack: boolean;
      path: SurveyQuestion[];
      kept: Answers;
    }
  | { kind: "review"; path: SurveyQuestion[]; kept: Answers }
  | { kind: "submit"; path: SurveyQuestion[]; kept: Answers };

export function nextStep(def: SurveyDef, answers: Answers, stage: Stage): Step {
  const w = walk(def, answers);
  // 持ち越すのは、まだ辿り着ける回答だけ（提出内容と一致させる）
  const kept = w.kept;
  if (w.next) return { kind: "ask", question: w.next, canGoBack: w.path.length > 1, path: w.path, kept };
  // 聞き終わった。確認を出す設定で、まだ出していなければ確認へ
  if (def.review && stage !== "review") return { kind: "review", path: w.path, kept };
  return { kind: "submit", path: w.path, kept };
}
