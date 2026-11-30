import { loadLineDefs } from "@/lib/defs";
import { distinctOptions, distinctValues, appendRow } from "@/lib/platform";
import type { SurveyDef, SurveyQuestion } from "@/lib/schema";
import { walk, back, type Answers } from "@/lib/survey";
import { nextStep } from "@/lib/flow";
import { normalizeAnswer } from "@/lib/answer";
import { MULTI_SEP } from "@/lib/condition";
import {
  renderQuestion,
  renderReview,
  decodePostback,
  choiceLabel,
  type Choice,
  type LineMessage,
} from "@/lib/render";
import { getThread, setThread, clearThread, type Thread } from "@/lib/store";
import type { LineEvent } from "@/lib/events";

/**
 * 住民との往復を進める（server 専用・IO あり）。
 *
 * 判断そのもの（次に何を聞くか・値が読めるか・どう見せるか）は
 * すべて純関数側（survey / answer / render）に置いてある。
 * ここがやるのは **読む・書く・繋ぐ** だけ ―― ここに判断を足すと、
 * テストできない場所に業務の意味が溜まっていく。
 */

const text = (t: string): LineMessage[] => [{ type: "text", text: t }];

/** 選択肢をマスタから引く（定義されていれば）。 */
async function choicesFor(q: SurveyQuestion): Promise<Choice[] | undefined> {
  if (q.input !== "select" && q.input !== "multiselect") return undefined;
  if (!q.optionsFrom) return q.options;
  try {
    return await distinctOptions(
      q.optionsFrom.dataset,
      q.optionsFrom.valueColumn,
      q.optionsFrom.labelColumn,
      q.optionsFrom.where,
    );
  } catch {
    // 選択肢を作れない＝定義か取込の問題。空で出すと住民は何も選べないので、
    // 固定の選択肢（あれば）に落とす
    return q.options;
  }
}

/**
 * いまの状態に合わせて「次に出すもの」を組み立てる。
 *
 * 何を出すかの判断は `nextStep`（純関数）に置いてあり、職員向けのプレビューも
 * 同じものを使う。ここがやるのは保存と、選択肢・見出しの解決だけ。
 */
async function advance(
  def: SurveyDef,
  t: Thread,
  opts: { repeat?: boolean } = {},
): Promise<LineMessage[]> {
  const step = nextStep(def, t.answers, t.stage);

  if (step.kind === "ask") {
    // 選びかけは、いま聞いている質問の分だけ残す。別の質問に移ったら捨てる
    const picking =
      t.picking && t.picking.question === step.question.id ? t.picking : null;
    await setThread({ ...t, answers: step.kept, page: t.page, stage: "asking", picking });
    const r = renderQuestion(def, step.question, {
      choices: await choicesFor(step.question),
      page: t.page,
      canGoBack: step.canGoBack,
      picked: picking?.values ?? [],
      repeat: opts.repeat,
    });
    return r.messages;
  }

  if (step.kind === "review") {
    await setThread({ ...t, answers: step.kept, page: 0, stage: "review", picking: null });
    const labels = await reviewLabels(step.path, step.kept);
    return renderReview(def, step.path, step.kept, (q, v) => labels[q.id] ?? v);
  }

  return submit(def, t.userId, step.path, step.kept);
}

/** 確認画面で値ではなく見出しを見せるための対応表。 */
async function reviewLabels(
  path: SurveyQuestion[],
  answers: Answers,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const q of path) {
    if (!(q.id in answers)) continue;
    out[q.id] =
      q.input === "select" || q.input === "multiselect"
        ? choiceLabel(q, answers[q.id], await choicesFor(q))
        : answers[q.id];
  }
  return out;
}

/**
 * 受付番号を採番して 1 行書く。
 *
 * 書く先は基盤（FDE_moc）のデータセット。**ここには台帳を持たない** ――
 * 持つと、同じ申請が 2 か所にあって、どちらが本当かを人が判断することになる。
 */
async function submit(
  def: SurveyDef,
  userId: string,
  path: SurveyQuestion[],
  answers: Answers,
): Promise<LineMessage[]> {
  const row: Record<string, string> = { [def.userColumn]: userId };
  if (def.answeredAtColumn) row[def.answeredAtColumn] = new Date().toISOString();
  for (const q of path) {
    if (q.id in answers) row[q.column] = answers[q.id];
    // 位置情報の住所は派生の回答として預かっている
    const addr = answers[`${q.id}:address`];
    if (q.addressColumn && addr !== undefined) row[q.addressColumn] = addr;
  }

  // 採番と「2 人に渡さない列」の守りは基盤側で行う（1 本の呼び出しの中）。
  // 判定と書き込みを同じトランザクションに収める必要があり、それは
  // DB を掴んでいる側でしか張れないため、ここでは組み立てて渡すだけにする。
  // **確かめてから書く、の 2 回に分けてはいけない**（同時に押した 2 人が両方通る）
  const r = await appendRow({
    dataset: def.dataset,
    row,
    key: { column: def.idColumn, prefix: def.receiptPrefix },
    unique: def.unique,
  });

  if (r.ok) {
    await clearThread(userId);
    return text(`${def.thanks}\n\n受付番号: ${r.key}`);
  }
  if ("taken" in r) return retake(def, userId, answers, r.taken);
  console.error(`[line] ${def.id}: 受付に失敗: ${r.error}`);
  return text("ただいま受付ができません。恐れ入りますが時間をおいてお試しください。");
}

/**
 * 先に取られた枠を聞き直す。
 *
 * その質問の回答だけを消して戻す。全部やり直させると、
 * 名前や連絡先まで打ち直しになって、埋まっていたのは枠だけなのに人が離れる。
 */
async function retake(
  def: SurveyDef,
  userId: string,
  answers: Answers,
  column: string,
): Promise<LineMessage[]> {
  const q = def.questions.find((x) => x.column === column);
  if (!q) return text("ただいま受付ができません。恐れ入りますが時間をおいてお試しください。");
  const rest = { ...answers };
  delete rest[q.id];
  const t: Thread = {
    userId,
    survey: def.id,
    answers: rest,
    page: 0,
    stage: "asking",
    picking: null,
    updatedAt: "",
  };
  await setThread(t);
  return [...text("申し訳ありません。ご希望の枠は先に埋まりました。"), ...(await advance(def, t))];
}

/** 開始できるアンケート（「1 人 1 回」の判定込み）。 */
async function startable(def: SurveyDef, userId: string): Promise<string | null> {
  if (!def.once) return null;
  try {
    const seen = await distinctValues(def.dataset, def.userColumn);
    if (seen.includes(userId)) return "このアンケートは回答済みです。ありがとうございました。";
  } catch {
    // 判定できないときは止めない（二重回答より、答えられないほうが困る）。
    // 列が無い・基盤に繋がらない場合もここに来る
  }
  return null;
}

async function start(def: SurveyDef, userId: string): Promise<LineMessage[]> {
  const blocked = await startable(def, userId);
  if (blocked) return text(blocked);
  const t: Thread = {
    userId,
    survey: def.id,
    answers: {},
    page: 0,
    stage: "asking",
    picking: null,
    updatedAt: "",
  };
  await setThread(t);
  const head = def.description ? text(`${def.label}\n\n${def.description}`) : [];
  return [...head, ...(await advance(def, t))];
}

/** 何も進んでいないときの案内。 */
function menu(surveys: SurveyDef[]): LineMessage[] {
  if (surveys.length === 0) return text("ただいまご利用いただける手続きはありません。");
  const list = surveys.map((s) => `・${s.label}`).join("\n");
  return text(`ご利用になる手続きの名前を送ってください。\n\n${list}`);
}

/**
 * 1 イベントを処理して、返すメッセージを決める。
 *
 * **ここでは送らない**（送るのは呼び出し側）。送信を混ぜると、
 * 「どう応答するか」をテストするのに LINE の資格情報が必要になる。
 */
export async function handle(event: LineEvent): Promise<LineMessage[]> {
  const { surveys } = await loadLineDefs();
  const byId = new Map(surveys.map((s) => [s.id, s]));

  if (event.kind === "unfollow") {
    // ブロックされたら途中の回答は預かり続けない
    await clearThread(event.userId);
    return [];
  }
  if (event.kind === "follow") {
    await clearThread(event.userId);
    return menu(surveys);
  }

  if (event.kind === "postback") {
    const p = decodePostback(event.data);
    if (!p) return text("恐れ入りますが、もう一度お試しください。");
    const def = byId.get(p.survey);
    if (!def) return menu(surveys);
    const t = await getThread(event.userId);
    if (!t || t.survey !== def.id) return start(def, event.userId);

    if (p.kind === "cancel") {
      await clearThread(event.userId);
      return text("入力をやめました。最初からやり直せます。");
    }
    if (p.kind === "back") {
      await setThread({ ...t, answers: back(def, t.answers), page: 0, stage: "asking" });
      const next = await getThread(event.userId);
      return next ? advance(def, next) : menu(surveys);
    }
    if (p.kind === "page") {
      await setThread({ ...t, page: p.page, stage: "asking" });
      const next = await getThread(event.userId);
      return next ? advance(def, next) : menu(surveys);
    }
    if (p.kind === "submit") {
      const w = walk(def, t.answers);
      // 確認画面を出したあとに定義が変わって、まだ聞くことがある場合もある
      if (w.next !== null) return advance(def, { ...t, stage: "asking" });
      return submit(def, event.userId, w.path, w.kept);
    }

    // 回答（ボタン・日時選択）と「回答しない」
    const w = walk(def, t.answers);
    const q = w.next;
    if (!q) return advance(def, t);
    if (q.id !== p.question) {
      // 前の質問のボタンを押し直した。黙って上書きすると、
      // 住民の画面に出ている質問と記録される先がずれる
      return advance(def, t);
    }
    if (p.kind === "skip") {
      if (q.required) return advance(def, t);
      return advance(def, {
        ...t,
        answers: { ...t.answers, [q.id]: "" },
        page: 0,
        picking: null,
      });
    }
    if (p.kind === "pick") {
      if (q.input !== "multiselect") return advance(def, t);
      // 押すたびに入れ替える。同じものをもう一度押せば外れる ――
      // LINE のボタンは状態を持てないので、外す操作も同じボタンに乗せる
      const now = t.picking?.question === q.id ? t.picking.values : [];
      const values = now.includes(p.value)
        ? now.filter((v) => v !== p.value)
        : [...now, p.value];
      return advance(
        def,
        { ...t, page: t.page, picking: { question: q.id, values } },
        { repeat: true },
      );
    }
    if (p.kind === "done") {
      if (q.input !== "multiselect") return advance(def, t);
      const values = t.picking?.question === q.id ? t.picking.values : [];
      if (values.length === 0 && q.required)
        return [
          ...text("1 つ以上選んでください。"),
          ...(await advance(def, { ...t, page: 0 })),
        ];
      return advance(def, {
        ...t,
        answers: { ...t.answers, [q.id]: values.join(MULTI_SEP) },
        page: 0,
        picking: null,
      });
    }
    // 日時選択の結果は params に入る（data の v は空）
    const raw = event.picked ?? (p.kind === "answer" ? p.value : "");
    const norm = normalizeAnswer(q, raw, await choicesFor(q));
    if (!norm.ok) return [...text(norm.message), ...(await advance(def, t))];
    return advance(def, {
      ...t,
      answers: { ...t.answers, [q.id]: norm.value },
      page: 0,
      picking: null,
    });
  }

  // ここから下は自由入力・写真
  const t = await getThread(event.userId);
  if (!t) {
    if (event.kind !== "text") return menu(surveys);
    const asked = event.text.trim();
    const hit =
      surveys.find((s) => s.label === asked) ??
      surveys.find((s) => s.id === asked) ??
      surveys.find((s) => asked !== "" && s.label.includes(asked));
    return hit ? start(hit, event.userId) : menu(surveys);
  }

  const def = byId.get(t.survey);
  if (!def) {
    // 進行中のアンケートが消された（定義を削除した）
    await clearThread(event.userId);
    return menu(surveys);
  }
  const w = walk(def, t.answers);
  if (!w.next) return advance(def, t);

  if (event.kind === "location") {
    if (w.next.input !== "location")
      return [
        ...text("恐れ入りますが、文字でご回答ください。"),
        ...(await advance(def, t)),
      ];
    // 座標は地図に出すため、住所は人が読むため。住所は派生の回答として持つ
    const answers: Answers = {
      ...t.answers,
      [w.next.id]: `${event.latitude},${event.longitude}`,
    };
    if (w.next.addressColumn && event.address)
      answers[`${w.next.id}:address`] = event.address;
    return advance(def, { ...t, answers, page: 0, picking: null });
  }

  if (event.kind === "file") {
    if (w.next.input !== "image")
      return [...text("恐れ入りますが、文字でご回答ください。"), ...(await advance(def, t))];
    // 画像の取り込みは別の層（取得して保存する）。ここでは受け取った印だけ残す
    return advance(def, {
      ...t,
      answers: { ...t.answers, [w.next.id]: event.messageId },
      page: 0,
      picking: null,
    });
  }

  const norm = normalizeAnswer(w.next, event.text, await choicesFor(w.next));
  if (!norm.ok) return [...text(norm.message), ...(await advance(def, t))];
  return advance(def, {
    ...t,
    answers: { ...t.answers, [w.next.id]: norm.value },
    page: 0,
    picking: null,
  });
}
