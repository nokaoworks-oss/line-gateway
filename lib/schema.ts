import { z } from "zod";
import { condition, formField, matchMode } from "@/lib/condition";

/**
 * LINE 窓口の宣言的定義。
 *
 * **これは FDE_moc の基盤（オントロジー）側には置かない。**
 * アンケートの分岐・予約の枠・配信の宛先は LINE 窓口という用途に固有のもので、
 * 基盤はドメインを持たないのが前提だから、ここに閉じる。
 * 逆向きの依存（基盤 → LINE）を作らないこと ――
 * 用途特化のものが基盤に 1 つ入ると、次からは入れてよい前例になる。
 *
 * 一方、**基盤のものは遠慮なく借りる**。条件（`condition`）・条件のつなぎ方
 * （`matchMode`）・入力欄（`formField`）は基盤の語彙で、ここで別物を作ると
 * 「画面の絞り込みでは書ける条件がアンケートでは書けない」という穴が空く。
 * 借りる方向は LINE → 基盤の一方向だけ。
 */

/**
 * アンケート 1 本の定義（LINE の窓口で住民に聞く）。
 *
 * 分岐のための条件は `condition`、つなぎ方は `matchMode` をそのまま使う。
 * アンケート専用の比較語彙を作ると「絞り込みでは書ける条件がアンケートでは書けない」
 * という穴が空く ―― 既存の検証・絞り込みと同じ言葉で書けることを優先する。
 *
 * **「戻ったときに値を消すか」という設定は置かない。**
 * 回答から経路を毎回引き直し、経路から外れた回答は捨てる（`lib/line/survey.ts`）。
 * 設定にすると「消さない」を選んだ利用者のところで、
 * 分岐を変えたのに前の枝の回答が残って提出される。
 * これは設定で選ばせる話ではなく、定義から導けることなので導く。
 */
export const surveyBranch = z.object({
  when: z.array(condition).min(1),
  match: matchMode,
  /**
   * 次に聞く質問の id。**省略すると、ここで打ち切る**（残りは聞かない）。
   * 「該当しない方は以上です」を表すのに専用の印を増やさないため。
   */
  to: z.string().optional(),
});
export type SurveyBranch = z.infer<typeof surveyBranch>;

/**
 * 質問 1 つ。聞き方は伝票入力の `formField` と同じ語彙
 * （列・見出し・入力種類・マスタからの選択肢）。
 *
 * `id` は回答の鍵かつ分岐の宛先なので、**作ったら変えない**。
 * 見出しを直しても回答は迷子にならないが、id を変えると分岐の宛先が切れる。
 */
export const surveyQuestion = formField.extend({
  id: z.string().min(1),
  /**
   * 聞き方。基盤の入力欄（文字・数値・日付・選択）に、LINE でしか聞けないものを足す。
   *
   * - `multiselect`: 当てはまるものを全部（配慮事項、受け取りたい情報の種類）。
   *   1 セルに `;` 区切りで入れる。絞り込みは `includes`（`contains` は
   *   「中央」が「中央区」に当たるので使わない）
   * - `location`: LINE の位置情報。緯度経度を入れる（通報に要る）
   * - `time` / `datetime`: 日時選択。`date` は日付だけなので足りない場面がある
   * - `image`: 写真（罹災証明など）
   *
   * `boolean` は作らない ―― 選択肢 2 つで同じことができ、
   * 「はい/いいえ」の文言は自治体ごとに違うので定義で書けたほうがよい。
   */
  input: z
    .enum(["text", "number", "date", "time", "datetime", "select", "multiselect", "location", "image"])
    .default("text"),
  /**
   * 位置情報のとき、住所も残す列（任意）。
   *
   * 座標は地図に出すため、住所は人が読むため ―― 役割が違うので両方要る。
   * 住所は LINE が位置情報と一緒に返してくるので、聞き直す必要はない。
   */
  addressColumn: z.string().optional(),
  /** 固定の選択肢（マスタから引くなら `optionsFrom` を使う）。 */
  options: z.array(z.object({ value: z.string().min(1), label: z.string().min(1) })).default([]),
  /**
   * 分岐。上から見て最初に当てはまったものに従う。
   * どれにも当てはまらなければ、定義に並んでいる次の質問へ進む
   * （分岐の無いアンケートでは `next` を空にしておけば上から順に聞く）。
   */
  next: z.array(surveyBranch).default([]),
});
export type SurveyQuestion = z.infer<typeof surveyQuestion>;

export const surveyDef = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().default(""),
  /** 回答の書き込み先データセット（取込元のみ。計算で作ったものには書けない）。 */
  dataset: z.string().min(1),
  /** 受付番号の列（主キー）。 */
  idColumn: z.string().min(1),
  /** 回答者の LINE 利用者 ID を書く列。同じ人の再回答を見つけるのに要る。 */
  userColumn: z.string().min(1),
  /** 回答日時を書く列。 */
  answeredAtColumn: z.string().optional(),
  questions: z.array(surveyQuestion).min(1),
  /** 送信前に確認画面を出すか。 */
  review: z.boolean().default(true),
  /** 受け付けたあとに返す文。 */
  thanks: z.string().default("ご回答ありがとうございました。"),
  /** 1 人 1 回に限るか。 */
  once: z.boolean().default(false),
  /**
   * 受付番号の接頭辞。住民が窓口に電話するとき口に出す番号なので、
   * 内部 ID ではなく読める形で採番する（伝票番号と同じ作り）。
   */
  receiptPrefix: z.string().default("R"),
  /**
   * 同じ値を 2 人に渡さない列。**予約はこれだけで成り立つ**
   * （「どの枠か」を聞く質問 ＋ その列を `unique` にする）。
   *
   * 予約のために別の仕組みを作らないのは、二重予約を防ぐ手段を
   * 2 つ持ちたくないからでもある。判定は取込先への書き込みと同じ
   * トランザクションの中で行うので、同時に押しても 1 人しか取れない。
   *
   * 空き枠の一覧は「枠マスタ − 予約済み」をパイプラインで作り、
   * 質問の `optionsFrom` でそれを指す。空き枠が古くて埋まった枠が出ても、
   * ここで弾いて聞き直すので二重には入らない。
   */
  unique: z.array(z.string()).default([]),
});
export type SurveyDef = z.infer<typeof surveyDef>;

/**
 * 一斉送信の **宛先** の定義。
 *
 * 本文はここに置かない。お知らせの文は送るたびに違う、その回だけのものなので、
 * defs（Git の唯一の真実）に置くと、お知らせ 1 通ごとに定義が増えていく。
 * defs が受け持つのは「誰に送れるか」＝宛先の決め方だけにする。
 *
 * 宛先は、住民が窓口で回答したときに記録した LINE 利用者 ID から引く。
 * つまり **こちらに連絡先を預けた人** にしか送れない。これは制約ではなく、
 * 友だち全員に送れてしまうほうが危ないという判断（送り先を間違えると取り消せない）。
 *
 * 条件は「すべてに当てはまる」（AND）でつなぐ。「A または B」に送りたいときは
 * 宛先の定義を 2 つ作る ―― 誰に届くかが読んで分かることを優先する。
 */
export const broadcastDef = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().default(""),
  /** 宛先を引くデータセット（アンケートの回答先など）。 */
  dataset: z.string().min(1),
  /** LINE 利用者 ID が入っている列。 */
  userColumn: z.string().min(1),
  /** 宛先の絞り込み（地区・回答内容など）。空なら全員。 */
  where: z.array(condition).default([]),
});
export type BroadcastDef = z.infer<typeof broadcastDef>;
