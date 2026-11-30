import { matches, MULTI_SEP } from "@/lib/condition";
import type { SurveyDef, SurveyQuestion } from "@/lib/schema";

/**
 * アンケートの進行（純関数・副作用なし）。
 *
 * 状態として持つのは **回答だけ**。「いま何問目か」は持たない。
 * 問番号を状態に持つと、分岐の定義を直した瞬間に途中の人の番号が意味を失う。
 * 回答だけを持ち、経路は毎回定義から引き直せば、定義を直しても
 * 途中の人は「その時点の回答から見て正しい次の質問」に合流する。
 *
 * この引き直しが、BotExpress が設定
 * （「前の質問に戻る時に値をクリアするか」）で利用者に選ばせている問題への答えでもある。
 * 枝を変えたときに前の枝の回答が残るのは、設定の良し悪しではなく
 * 「経路を状態として持っているのに引き直していない」ことの帰結なので、
 * 経路から外れた回答は **分岐の判定からも見えない** ようにしてある。
 * 見えないので、残って提出されることも起こらない。
 */

/** 質問 id → 回答。空文字は「聞いたが答えなかった」で、未設定（キーが無い）とは別。 */
export type Answers = Record<string, string>;

export type Walk = {
  /** いま辿っている質問の並び（先頭から。最後は次に聞く質問）。 */
  path: SurveyQuestion[];
  /** 次に聞く質問。null なら聞き終わり。 */
  next: SurveyQuestion | null;
  /**
   * 持ち続ける回答。**まだ辿り着ける質問の回答は捨てない**。
   *
   * 「経路の上にあるか」で切ると、次に聞く質問より後の回答が全部消える。
   * 枠を聞き直すだけで名前まで打ち直しになる（実際にそうなった）。
   * 捨てるのは **もう辿り着けない** と確定した分だけにする。
   */
  kept: Answers;
  /** もう辿り着けない回答の質問 id（枝を変えた結果、聞かなかったことになった分）。 */
  stale: string[];
};

/**
 * 回答から経路を引き、次に聞く質問を決める。
 *
 * 分岐の判定に渡すのは「ここまでに通った質問の回答」だけ。
 * 全回答を渡すと、外れた枝に残っている値で分岐が決まってしまう。
 */
export function walk(def: SurveyDef, answers: Answers): Walk {
  const byId = new Map(def.questions.map((q) => [q.id, q]));
  const order = new Map(def.questions.map((q, i) => [q.id, i]));
  const path: SurveyQuestion[] = [];
  // 分岐の判定に使うのは「ここまでに通った質問の回答」だけ。
  // 全回答を渡すと、外れた枝に残っている値で分岐が決まってしまう
  const onPath: Answers = {};
  const seen = new Set<string>();
  let next: SurveyQuestion | null = null;
  let cur: SurveyQuestion | undefined = def.questions[0];

  while (cur) {
    // 定義が循環していたら打ち切る（problems() が保存時に弾くが、
    // 既に保存されている定義で無限に回らないよう、ここでも止める）
    if (seen.has(cur.id)) break;
    seen.add(cur.id);
    path.push(cur);
    if (!(cur.id in answers)) {
      next = cur;
      break;
    }
    onPath[cur.id] = answers[cur.id];
    cur = stepFrom(cur, onPath, byId, order, def.questions);
  }

  const alive = reachable(def, path, next, byId, order);
  // 派生の回答（位置情報の住所など `<質問id>:<名前>`）は、もとの質問と運命を共にする。
  // 別物として扱うと、質問は残っているのに住所だけ捨てられる
  const ok = (key: string) => alive.has(key) || alive.has(key.split(":")[0]);
  const kept = Object.fromEntries(Object.entries(answers).filter(([id]) => ok(id))) as Answers;
  const stale = Object.keys(answers).filter((id) => !ok(id));
  return { path, next, kept, stale };
}

/**
 * まだ辿り着ける質問。
 *
 * 次に聞く質問から **前方にたどれる全部**（分岐の宛先と、並び順の次）。
 * 条件は見ない ―― 次の質問の答えがまだ無いのに条件で枝を決めると、
 * 本当は聞かれる質問の回答を先に捨ててしまう。
 * 迷ったら「残す」側に倒す。提出されるのは `path` の質問だけなので、
 * 残しすぎても古い回答が申請に混ざることはない。
 */
function reachable(
  def: SurveyDef,
  path: SurveyQuestion[],
  next: SurveyQuestion | null,
  byId: Map<string, SurveyQuestion>,
  order: Map<string, number>,
): Set<string> {
  const alive = new Set(path.map((q) => q.id));
  if (!next) return alive;
  const stack = [next.id];
  const done = new Set<string>();
  while (stack.length) {
    const id = stack.pop() as string;
    if (done.has(id)) continue;
    done.add(id);
    alive.add(id);
    const q = byId.get(id);
    if (!q) continue;
    for (const b of q.next) if (b.to) stack.push(b.to);
    const i = order.get(id);
    const succ = i === undefined ? undefined : def.questions[i + 1];
    if (succ) stack.push(succ.id);
  }
  return alive;
}

function stepFrom(
  q: SurveyQuestion,
  seenAnswers: Answers,
  byId: Map<string, SurveyQuestion>,
  order: Map<string, number>,
  questions: SurveyQuestion[],
): SurveyQuestion | undefined {
  for (const b of q.next) {
    if (!matches(seenAnswers, b.when, b.match)) continue;
    // to を省いた分岐は「ここで打ち切る」
    return b.to === undefined ? undefined : byId.get(b.to);
  }
  const i = order.get(q.id);
  return i === undefined ? undefined : questions[i + 1];
}

/** 聞き終わったか。 */
export function isComplete(def: SurveyDef, answers: Answers): boolean {
  return walk(def, answers).next === null;
}

/**
 * 1 つ前の質問に戻す（回答を 1 つ取り消す）。
 *
 * 取り消すのは **経路の最後の回答** だけ。巻き戻した結果として
 * 下流の回答が経路から外れれば、次の walk で勝手に消える ――
 * ここで下流まで消しに行く必要はない。
 */
export function back(def: SurveyDef, answers: Answers): Answers {
  const { path } = walk(def, answers);
  // path の末尾は「次に聞く質問」（未回答）なので、その 1 つ前が最後の回答
  const answered = path.filter((q) => q.id in answers);
  const last = answered[answered.length - 1];
  if (!last) return answers;
  const copy = { ...answers };
  delete copy[last.id];
  return copy;
}

/**
 * 定義そのものの問題（保存前に弾くため）。
 *
 * 分岐は **前方向のみ** に限る。後ろに戻る分岐を許すと循環が作れてしまい、
 * 「ある枝に入った人だけが延々と同じ質問に戻る」定義が保存できてしまう。
 * 「前の質問に戻る」は利用者の操作（back）で足りるので、分岐で戻る必要はない。
 */
export function problems(def: SurveyDef): string[] {
  const out: string[] = [];
  const order = new Map<string, number>();
  def.questions.forEach((q, i) => {
    if (order.has(q.id)) out.push(`質問の id が重複しています: ${q.id}`);
    else order.set(q.id, i);
  });
  for (const q of def.questions) {
    const from = order.get(q.id) ?? -1;
    for (const b of q.next) {
      if (b.to === undefined) continue;
      const to = order.get(b.to);
      if (to === undefined) {
        out.push(`分岐の宛先が見つかりません: ${q.id} → ${b.to}`);
        continue;
      }
      if (to <= from) out.push(`分岐が前に戻っています: ${q.id} → ${b.to}`);
    }
    for (const c of q.next.flatMap((b) => b.when)) {
      const at = order.get(c.attribute);
      if (at === undefined) {
        out.push(`分岐の条件が参照している質問がありません: ${q.id} → ${c.attribute}`);
        continue;
      }
      // まだ聞いていない質問の回答で分岐はできない。保存できると、
      // その条件は常に空扱いで判定され、作った人の意図と違う枝に流れる
      if (at > from) out.push(`まだ聞いていない質問で分岐しています: ${q.id} → ${c.attribute}`);
    }
  }
  for (const q of def.questions) {
    // 複数選択は 1 セルに `;` で並べるので、値そのものに `;` があると
    // 保存した瞬間に 2 つの選択として読まれてしまう
    if (q.input === "multiselect")
      for (const o of q.options)
        if (o.value.includes(MULTI_SEP))
          out.push(`選択肢の値に ${MULTI_SEP} は使えません: ${q.id} → ${o.value}`);
    if (q.addressColumn && q.input !== "location")
      out.push(`住所の列は位置情報の質問にしか置けません: ${q.id}`);
  }
  // 「2 人に渡さない列」は、どれかの質問が書き込む列でなければ効かない。
  // 効かないまま保存できると、二重予約を防いでいるつもりで防げていない
  const written = new Set(def.questions.map((q) => q.column));
  for (const col of def.unique)
    if (!written.has(col))
      out.push(`unique の列を書き込む質問がありません: ${col}`);
  return out;
}
