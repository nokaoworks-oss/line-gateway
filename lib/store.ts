import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import type { Answers } from "@/lib/survey";

/**
 * 進行中の会話と、処理済みイベントの記録（server 専用）。
 *
 * ここに置くのは **業務データではない**（回答が確定するまでの途中の状態）。
 * 確定したら基盤（FDE_moc）のデータセットに 1 行書いて、ここからは消える。
 * つまりこの DB が消えても、失われるのは「入力途中の人の続き」だけ ――
 * 台帳はこちらに無い。だからバックアップの要らない持ち物として扱える。
 *
 * 会話の状態として持つのは「どのアンケートか」と「回答」だけ。
 * 何問目かは持たない ―― 経路は定義から引き直す（`lib/survey.ts` の理由と同じ）。
 *
 * 保存先は Node 同梱の SQLite（`node:sqlite`）。ネイティブ依存を増やさないため ――
 * 基盤の DuckDB をここから開くことはできない（向こうが掴んでいる間、
 * 別プロセスからは読み取り専用でも開けない。実測）。だから持ち物は分ける。
 */

export type Thread = {
  userId: string;
  survey: string;
  answers: Answers;
  /** 選択肢の頁（13 個を超える質問のため）。 */
  page: number;
  /** asking: まだ聞いている / review: 確認画面を出した。 */
  stage: "asking" | "review";
  /**
   * 複数選択で、いま選ばれている途中の値。
   *
   * 回答（`answers`）には「選び終わった」を押すまで入れない ――
   * 入れてしまうと経路が先へ進み、1 つ選んだ時点で次の質問になる。
   * 持つのは **いま聞いている質問 1 つ分だけ**。前の質問に戻れば捨てる
   * （段階を覚えているのではなく、入力途中の値を預かっているだけ）。
   */
  picking: { question: string; values: string[] } | null;
  updatedAt: string;
};

/** 置き場。コンテナで動かすときはここをボリュームにする。 */
export function dataDir(): string {
  const env = process.env.DATA_DIR ?? "";
  if (env !== "") return env;
  const home = process.env.LOCALAPPDATA ?? process.env.HOME ?? os.tmpdir();
  return path.join(home, "line-gateway");
}

type Global = { __lineGatewayDb?: DatabaseSync; __lineGatewayDbPath?: string };
const g = globalThis as unknown as Global;

/**
 * 接続は 1 プロセスに 1 本だけ持つ。
 *
 * 開くたびに繋ぐと、SQLite のファイルロックで互いに待たせ合う。
 * 置き場が変わったとき（テスト）は開き直す。
 */
function db(): DatabaseSync {
  const file = path.join(dataDir(), "line.sqlite");
  if (g.__lineGatewayDb && g.__lineGatewayDbPath === file) return g.__lineGatewayDb;
  closeStore();
  mkdirSync(path.dirname(file), { recursive: true });
  const c = new DatabaseSync(file);
  // 読みと書きが待ち合わないようにする。Webhook は同時に何本も来る
  c.exec("pragma journal_mode = wal");
  c.exec("pragma busy_timeout = 5000");
  c.exec(
    `create table if not exists line_threads (
       user_id text primary key, survey text, answers text,
       page integer, stage text, updated_at text, picking text
     )`,
  );
  // 処理済みイベント。LINE は「同じイベントが 2 回届くことがある」と明記しており、
  // 再送も来る。本文や時刻では重複を判定できないので webhookEventId を鍵にする
  c.exec(`create table if not exists line_seen (event_id text primary key, seen_at text)`);
  // 一斉送信の記録。誰に届かなかったかを残す（宛先の中身は残さない）
  c.exec(
    `create table if not exists line_broadcasts (
       id text primary key, broadcast text, body text,
       total integer, sent integer, failed integer,
       started_at text, finished_at text, detail text
     )`,
  );
  g.__lineGatewayDb = c;
  g.__lineGatewayDbPath = file;
  return c;
}

/** テストと終了処理のため。次の呼び出しで開き直す。 */
export function closeStore(): void {
  if (!g.__lineGatewayDb) return;
  try {
    g.__lineGatewayDb.close();
  } catch {
    // 既に閉じている
  }
  g.__lineGatewayDb = undefined;
  g.__lineGatewayDbPath = undefined;
}

/**
 * 呼び出し側は `await` のまま。
 *
 * `node:sqlite` は同期 API だが、署名を同期に変えると handle / route の全てを
 * 書き換えることになり、保存先を差し替えたことが呼び出し側に漏れる。
 */
export async function getThread(userId: string): Promise<Thread | null> {
  const row = db()
    .prepare(
      `select survey, answers, page, stage, updated_at, picking
       from line_threads where user_id = ?`,
    )
    .get(userId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    userId,
    survey: String(row.survey ?? ""),
    answers: readAnswers(row.answers),
    page: Number(row.page ?? 0),
    stage: row.stage === "review" ? "review" : "asking",
    picking: readPicking(row.picking),
    updatedAt: String(row.updated_at ?? ""),
  };
}

/** 中身が壊れていても会話を落とさない（最初から聞き直しになるだけ）。 */
function readAnswers(raw: unknown): Answers {
  try {
    const parsed = JSON.parse(String(raw ?? "{}")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")]),
    );
  } catch {
    return {};
  }
}

/** 選びかけを読む。壊れていても会話を落とさない（選び直しになるだけ）。 */
function readPicking(raw: unknown): Thread["picking"] {
  try {
    const v = JSON.parse(String(raw ?? "null")) as unknown;
    if (!v || typeof v !== "object") return null;
    const o = v as { question?: unknown; values?: unknown };
    if (typeof o.question !== "string" || !Array.isArray(o.values)) return null;
    return { question: o.question, values: o.values.map((x) => String(x ?? "")) };
  } catch {
    return null;
  }
}

export async function setThread(t: Omit<Thread, "updatedAt">): Promise<void> {
  db()
    .prepare(
      `insert into line_threads (user_id, survey, answers, page, stage, updated_at, picking)
       values (?, ?, ?, ?, ?, ?, ?)
       on conflict (user_id) do update set
         survey = excluded.survey, answers = excluded.answers,
         page = excluded.page, stage = excluded.stage,
         updated_at = excluded.updated_at, picking = excluded.picking`,
    )
    .run(
      t.userId,
      t.survey,
      JSON.stringify(t.answers),
      t.page,
      t.stage,
      new Date().toISOString(),
      JSON.stringify(t.picking),
    );
}

export async function clearThread(userId: string): Promise<void> {
  db().prepare(`delete from line_threads where user_id = ?`).run(userId);
}

/**
 * このイベントを初めて見たかを記録する。2 回目は false。
 *
 * 判定と記録を 1 文でやる（`insert ... on conflict do nothing` の変更行数を見る）。
 * 「見たか調べる」→「記録する」に分けると、同じイベントが同時に 2 回届いたとき
 * 両方が「初めて」と答えて、申請が 2 件できる。
 */
export async function markSeen(eventId: string): Promise<boolean> {
  if (!eventId) return true; // id が無いイベントは重複判定できない。処理はする
  const r = db()
    .prepare(
      `insert into line_seen (event_id, seen_at) values (?, ?)
       on conflict (event_id) do nothing`,
    )
    .run(eventId, new Date().toISOString());
  return Number(r.changes) > 0;
}

/**
 * 古い記録を落とす。
 *
 * LINE の再送は長くは続かないので、ここを無限に伸ばす意味がない。
 * 放置すると、窓口を長く使うほど重複判定のテーブルだけが育ち続ける。
 */
export async function sweepSeen(days = 7): Promise<number> {
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  return Number(db().prepare(`delete from line_seen where seen_at < ?`).run(cutoff).changes);
}

/**
 * 放置された会話を落とす。
 *
 * 途中でやめた人の回答が残り続けると、半端な個人情報を抱えることになる。
 * 「残したほうが親切」ではなく「預かったままにしない」を既定にする。
 */
export async function sweepThreads(days = 3): Promise<number> {
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  return Number(
    db().prepare(`delete from line_threads where updated_at < ?`).run(cutoff).changes,
  );
}

/** 一斉送信 1 回分の記録。 */
export type RunRecord = {
  id: string;
  broadcast: string;
  text: string;
  total: number;
  sent: number;
  failed: number;
  startedAt: string;
  finishedAt: string;
  detail: string;
};

/** 記録を 1 件足す（内容は `lib/broadcast.ts` が決める）。 */
export async function saveRun(run: RunRecord): Promise<void> {
  db()
    .prepare(
      `insert into line_broadcasts
         (id, broadcast, body, total, sent, failed, started_at, finished_at, detail)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      run.id,
      run.broadcast,
      run.text,
      run.total,
      run.sent,
      run.failed,
      run.startedAt,
      run.finishedAt,
      run.detail,
    );
}

/** 送った記録（新しい順）。 */
export async function readRuns(limit = 50): Promise<RunRecord[]> {
  const rows = db()
    .prepare(
      `select id, broadcast, body, total, sent, failed, started_at, finished_at, detail
       from line_broadcasts order by started_at desc limit ?`,
    )
    .all(Math.max(1, Math.min(500, Math.trunc(limit)))) as Record<string, unknown>[];
  return rows.map((x) => ({
    id: String(x.id ?? ""),
    broadcast: String(x.broadcast ?? ""),
    text: String(x.body ?? ""),
    total: Number(x.total ?? 0),
    sent: Number(x.sent ?? 0),
    failed: Number(x.failed ?? 0),
    startedAt: String(x.started_at ?? ""),
    finishedAt: String(x.finished_at ?? ""),
    detail: String(x.detail ?? ""),
  }));
}
