import type { SurveyDef, SurveyQuestion } from "@/lib/schema";
import type { Answers } from "@/lib/survey";
import { multiValues } from "@/lib/condition";

/**
 * 質問を LINE のメッセージに直す（純関数）。
 *
 * LINE 側の上限をここ 1 箇所に閉じ込める。上限は向こうの仕様で、
 * 業務の都合ではないので defs には置かない（置くと利用者が 13 を 20 に書き換えられてしまう）。
 *
 * 入り切らないときに **黙って切り捨てない** ことを方針にしている。
 * 選択肢が 13 を超えるなら「次の選択肢」で送り、
 * それでも扱えない値（長すぎる選択肢の値）は issues に挙げて画面で見えるようにする。
 * 切り捨てると「選べない選択肢がある」ことに誰も気付けない。
 */

/** クイックリプライに置ける個数（LINE の上限）。 */
export const QUICK_REPLY_MAX = 13;
/** ボタン等のラベルの長さ（LINE の上限）。 */
export const LABEL_MAX = 20;
/** postback の data の長さ（LINE の上限）。 */
export const POSTBACK_DATA_MAX = 300;

type Action =
  | { type: "postback"; label: string; data: string; displayText?: string }
  | {
      type: "datetimepicker";
      label: string;
      data: string;
      mode: "date" | "time" | "datetime";
      initial?: string;
      min?: string;
      max?: string;
    }
  | { type: "camera"; label: string }
  | { type: "cameraRoll"; label: string }
  | { type: "location"; label: string };

export type LineMessage = {
  type: "text";
  text: string;
  quickReply?: { items: { type: "action"; action: Action }[] };
};

/** 選択肢 1 つ（固定でもマスタ由来でも、ここに揃えてから渡す）。 */
export type Choice = { value: string; label: string };

/** ラベルを LINE の上限に収める（表示だけの切り詰め）。 */
function fitLabel(s: string): string {
  return s.length <= LABEL_MAX ? s : `${s.slice(0, LABEL_MAX - 1)}…`;
}

/**
 * postback に載せる識別子。
 *
 * 画面の状態をこちらで覚えず、**押したボタン自身に書いておく**。
 * 「いま何を聞いているか」をサーバ側の一時状態に持つと、
 * 利用者が前のボタンを押し直したときに別の質問の回答として記録される。
 */
export type Postback =
  | { kind: "answer"; survey: string; question: string; value: string }
  /** 複数選択で 1 つ選ぶ／外す（押すたびに切り替わる）。 */
  | { kind: "pick"; survey: string; question: string; value: string }
  /** 複数選択の「選び終わった」。ここで初めて回答として確定する。 */
  | { kind: "done"; survey: string; question: string }
  | { kind: "skip"; survey: string; question: string }
  | { kind: "back"; survey: string }
  | { kind: "page"; survey: string; question: string; page: number }
  | { kind: "submit"; survey: string }
  | { kind: "cancel"; survey: string };

export function encodePostback(p: Postback): string {
  const q = new URLSearchParams({ k: p.kind, s: p.survey });
  if ("question" in p) q.set("q", p.question);
  if (p.kind === "answer" || p.kind === "pick") q.set("v", p.value);
  if (p.kind === "page") q.set("p", String(p.page));
  return q.toString();
}

/** 押されたボタンを読む。読めない形は null（前の形のボタンが押されても落ちない）。 */
export function decodePostback(data: string): Postback | null {
  const q = new URLSearchParams(data);
  const kind = q.get("k") ?? "";
  const survey = q.get("s") ?? "";
  const question = q.get("q") ?? "";
  if (!survey) return null;
  switch (kind) {
    case "answer":
    case "pick":
      return question ? { kind, survey, question, value: q.get("v") ?? "" } : null;
    case "skip":
    case "done":
      return question ? { kind, survey, question } : null;
    case "page": {
      const p = Number(q.get("p"));
      return question && Number.isInteger(p) && p >= 0
        ? { kind, survey, question, page: p }
        : null;
    }
    case "back":
    case "submit":
    case "cancel":
      return { kind, survey };
    default:
      return null;
  }
}

/**
 * 1 問を送る形にする。
 *
 * `choices` は呼び出し側で解決済みのものを渡す（マスタ参照は IO なのでここでは行わない）。
 * `page` は選択肢が入り切らないときの頁、`picked` は複数選択でいま選ばれている値。
 */
export function renderQuestion(
  def: SurveyDef,
  q: SurveyQuestion,
  opts: {
    choices?: Choice[];
    page?: number;
    canGoBack?: boolean;
    /** 複数選択でいま選ばれている値。 */
    picked?: string[];
    /**
     * 同じ質問を出し直しているか（複数選択で 1 つ選んだ直後など）。
     *
     * LINE のボタンは状態を持てないので、選ぶたびに出し直すしかない。
     * そのたびに質問文を丸ごと繰り返すとトークが埋まって、
     * 何を選んでいるのかかえって分からなくなる。出し直しは短く。
     */
    repeat?: boolean;
  } = {},
): { messages: LineMessage[]; issues: string[]; hasMore: boolean } {
  const issues: string[] = [];
  const items: { type: "action"; action: Action }[] = [];
  const page = opts.page ?? 0;
  const picked = opts.picked ?? [];
  const multi = q.input === "multiselect";
  let hasMore = false;

  // 「戻る」「回答しない」「選び終わった」に使う枠を先に数える。
  // 先に選択肢を詰めてから足すと、最後の選択肢が押し出されて消える
  const extras = (opts.canGoBack ? 1 : 0) + (q.required ? 0 : 1) + (multi ? 1 : 0);

  if (q.input === "select" || multi) {
    const all = opts.choices ?? q.options;
    const fits = all.filter((c) => {
      const ok =
        encodePostback({
          kind: multi ? "pick" : "answer",
          survey: def.id,
          question: q.id,
          value: c.value,
        }).length <= POSTBACK_DATA_MAX;
      if (!ok) issues.push(`選択肢の値が長すぎて送れません: ${q.id} → ${c.value}`);
      return ok;
    });
    // 頁送りの枠は、残りがあるときだけ要る
    const paged = QUICK_REPLY_MAX - extras - 1;
    const room = QUICK_REPLY_MAX - extras;
    const start = page * paged;
    const needsPaging = fits.length - start > room;
    const size = needsPaging ? paged : room;
    const slice = fits.slice(start, start + size);
    if (slice.length === 0 && fits.length > 0) issues.push(`選択肢の頁が範囲外です: ${q.id}`);
    for (const c of slice) {
      const on = picked.includes(c.value);
      items.push({
        type: "action",
        action: {
          type: "postback",
          // 選んだものに印を付けて出し直す。LINE のボタンは状態を持てないので、
          // 「いま何が選ばれているか」は文字で見せるしかない
          label: fitLabel(on ? `✓ ${c.label}` : c.label),
          data: encodePostback({
            kind: multi ? "pick" : "answer",
            survey: def.id,
            question: q.id,
            value: c.value,
          }),
          // 押した内容がトークに残るようにする（後から見返せる）
          displayText: (on ? `${c.label} を外す` : c.label).slice(0, POSTBACK_DATA_MAX),
        },
      });
    }
    hasMore = start + size < fits.length;
    if (hasMore)
      items.push({
        type: "action",
        action: {
          type: "postback",
          label: "次の選択肢 ▶",
          data: encodePostback({
            kind: "page",
            survey: def.id,
            question: q.id,
            page: page + 1,
          }),
        },
      });
  } else if (q.input === "date" || q.input === "time" || q.input === "datetime") {
    items.push({
      type: "action",
      action: {
        type: "datetimepicker",
        label: q.input === "time" ? "時刻を選ぶ" : q.input === "datetime" ? "日時を選ぶ" : "日付を選ぶ",
        data: encodePostback({ kind: "answer", survey: def.id, question: q.id, value: "" }),
        mode: q.input,
      },
    });
  } else if (q.input === "location") {
    items.push({ type: "action", action: { type: "location", label: "位置情報を送る" } });
  } else if (q.input === "image") {
    items.push({ type: "action", action: { type: "camera", label: "カメラ" } });
    items.push({ type: "action", action: { type: "cameraRoll", label: "写真を選ぶ" } });
  }

  if (multi)
    items.push({
      type: "action",
      action: {
        type: "postback",
        label: picked.length > 0 ? `選び終わった（${picked.length}）` : "選び終わった",
        data: encodePostback({ kind: "done", survey: def.id, question: q.id }),
        displayText: "選び終わった",
      },
    });
  if (!q.required)
    items.push({
      type: "action",
      action: {
        type: "postback",
        label: "回答しない",
        data: encodePostback({ kind: "skip", survey: def.id, question: q.id }),
        displayText: "回答しない",
      },
    });
  if (opts.canGoBack)
    items.push({
      type: "action",
      action: {
        type: "postback",
        label: "◀ 前の質問",
        data: encodePostback({ kind: "back", survey: def.id }),
        displayText: "前の質問に戻る",
      },
    });

  const hint: Partial<Record<SurveyQuestion["input"], string>> = {
    number: "（数字で入力してください）",
    image: "（写真を送ってください）",
    location: "（下のボタンから位置情報を送ってください）",
    multiselect: "（当てはまるものをすべて選び、「選び終わった」を押してください）",
    time: "（時刻を選んでください）",
    datetime: "（日時を選んでください）",
  };
  const extra = hint[q.input];
  let text = extra ? `${q.label}\n${extra}` : q.label;
  if (multi && opts.repeat) {
    const all = opts.choices ?? q.options;
    const names = picked.map((v) => all.find((c) => c.value === v)?.label ?? v);
    text =
      names.length > 0
        ? `選択中: ${names.join("、")}`
        : "選択を解除しました。当てはまるものを選んでください。";
  }

  return {
    messages: [{ type: "text", text, ...(items.length ? { quickReply: { items } } : {}) }],
    issues,
    hasMore,
  };
}

/**
 * 送信前の確認。
 *
 * 出すのは `walk()` の `kept`（経路上の回答）だけ。
 * 全回答を渡さないので、外れた枝の回答が確認画面に出ることが起こらない。
 */
export function renderReview(
  def: SurveyDef,
  path: SurveyQuestion[],
  kept: Answers,
  labelOf: (q: SurveyQuestion, value: string) => string = (_q, v) => v,
): LineMessage[] {
  const lines = path
    .filter((q) => q.id in kept)
    .map((q) => `${q.label}\n→ ${labelOf(q, kept[q.id]) || "（回答なし）"}`);
  return [
    {
      type: "text",
      text: `以下の内容で送信します。\n\n${lines.join("\n\n")}`,
      quickReply: {
        items: [
          {
            type: "action",
            action: {
              type: "postback",
              label: "送信する",
              data: encodePostback({ kind: "submit", survey: def.id }),
              displayText: "送信する",
            },
          },
          {
            type: "action",
            action: {
              type: "postback",
              label: "◀ 修正する",
              data: encodePostback({ kind: "back", survey: def.id }),
              displayText: "修正する",
            },
          },
          {
            type: "action",
            action: {
              type: "postback",
              label: "やめる",
              data: encodePostback({ kind: "cancel", survey: def.id }),
              displayText: "やめる",
            },
          },
        ],
      },
    },
  ];
}

/**
 * 記録された値を見出しに直す（確認画面用）。
 *
 * 複数選択は 1 セルに `;` 区切りで入っているので、ばらして 1 つずつ直す。
 * 値のまま見せると、住民は自分が何を選んだのか確かめられない。
 */
export function choiceLabel(q: SurveyQuestion, value: string, choices?: Choice[]): string {
  const one = (v: string) => {
    const found = (choices ?? q.options).find((c) => c.value === v);
    return found ? found.label : v;
  };
  if (q.input !== "multiselect") return one(value);
  const vs = multiValues(value);
  return vs.length === 0 ? "" : vs.map(one).join("、");
}
