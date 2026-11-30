import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { surveyDef, broadcastDef, type SurveyDef, type BroadcastDef } from "@/lib/schema";
import { problems } from "@/lib/survey";

/**
 * 窓口の宣言の読み書き（server 専用）。
 *
 * **宣言がこのサービスの唯一の真実**。質問の順・分岐・書き込み先・宛先の絞り込みは
 * すべて JSON で、コードには型名も列名も文言も持たない（基盤と同じ構え）。
 * 画面から編集できるのはこの JSON で、コードは触らない。
 *
 * 置き場は `DEFS_DIR`（既定はリポジトリの `defs/`）。
 * Git の作業ツリーなら保存のたびにコミットする ―― 誰がいつ何を変えたかが
 * 残らないと、住民に出ている文言が変わった理由を後から誰も言えなくなる。
 * コミットできない環境（Git の無いコンテナ等）では保存だけ行い、警告を 1 行残す。
 */

const SURVEYS = "surveys";
const BROADCASTS = "broadcasts";

export function defsDir(): string {
  return process.env.DEFS_DIR ?? path.join(process.cwd(), "defs");
}

export type LineDefs = { surveys: SurveyDef[]; broadcasts: BroadcastDef[] };

/**
 * 置き場の組み立てはここ 1 か所だけ。
 *
 * `turbopackIgnore` を付けるのは、置き場が実行時に決まる（`DEFS_DIR`）ため ――
 * 付けないとビルドが「どこを読むか分からない」と見て、プロジェクト全体を
 * 成果物に抱き込む（公開フォルダやソースまで配られる）。
 */
function kindDir(kind: string): string {
  return path.join(/*turbopackIgnore: true*/ defsDir(), kind);
}

function defFile(kind: string, id: string): string {
  return path.join(/*turbopackIgnore: true*/ kindDir(kind), `${safeId(id)}.json`);
}

/**
 * 1 つの区分を読む。
 *
 * 1 ファイルが壊れていても残りを読む ―― 全部を落とすと、
 * 1 つの書き間違いで窓口が丸ごと閉じる。壊れたものは警告に出す。
 */
async function readKind(kind: string): Promise<unknown[]> {
  const dir = kindDir(kind);
  let names: string[];
  try {
    names = (await fs.readdir(dir))
      .filter((n) => n.endsWith(".json"))
      .sort();
  } catch {
    return []; // まだ 1 つも作っていない
  }
  const out: unknown[] = [];
  for (const n of names) {
    try {
      out.push(
        JSON.parse(await fs.readFile(path.join(/*turbopackIgnore: true*/ dir, n), "utf8")),
      );
    } catch (e) {
      console.error(`[defs] ${kind}/${n} を読めません: ${e instanceof Error ? e.message : e}`);
    }
  }
  return out;
}

/** 形の合わないものは落として警告に出す（窓口は開いたままにする）。 */
function parseAll<T>(raw: unknown[], parse: (v: unknown) => T, kind: string): T[] {
  const out: T[] = [];
  for (const r of raw) {
    try {
      out.push(parse(r));
    } catch (e) {
      console.error(
        `[defs] ${kind} の形が正しくありません: ${e instanceof Error ? e.message : e}`,
      );
    }
  }
  return out;
}

export async function loadLineDefs(): Promise<LineDefs> {
  const [surveys, broadcasts] = await Promise.all([readKind(SURVEYS), readKind(BROADCASTS)]);
  return {
    surveys: parseAll(surveys, (v) => surveyDef.parse(v), SURVEYS),
    broadcasts: parseAll(broadcasts, (v) => broadcastDef.parse(v), BROADCASTS),
  };
}

/** `id` はファイル名になる。経路を抜けられる値を通さない。 */
function safeId(id: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id))
    throw new Error(`id の形が正しくありません: ${id}`);
  return id;
}

async function writeDef(
  kind: string,
  id: string,
  value: unknown,
  message: string,
): Promise<void> {
  await fs.mkdir(kindDir(kind), { recursive: true });
  const file = defFile(kind, id);
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await commit(file, message);
}

async function removeDef(kind: string, id: string, message: string): Promise<void> {
  const file = defFile(kind, id);
  await fs.rm(file, { force: true });
  await commit(file, message);
}

/**
 * Git に残す（できなければ警告だけ）。
 *
 * 失敗を例外にしないのは、**保存そのものは成功している**ため ――
 * ここで投げると、職員の画面には「保存できませんでした」と出るのに
 * ファイルは書き換わっており、画面と中身が食い違う。
 */
async function commit(file: string, message: string): Promise<void> {
  const cwd = defsDir();
  const run = (args: string[]) =>
    new Promise<void>((resolve, reject) => {
      execFile("git", args, { cwd, timeout: 10_000 }, (err) => (err ? reject(err) : resolve()));
    });
  try {
    await run(["rev-parse", "--is-inside-work-tree"]);
    await run(["add", "--", file]);
    await run(["commit", "-m", message, "--", file]);
  } catch (e) {
    console.warn(
      `[defs] Git に残せません（保存は済んでいます）: ${e instanceof Error ? e.message : e}`,
    );
  }
}

/**
 * アンケートを保存する。
 *
 * 宛先の切れた分岐・循環を保存させない。保存できてしまうと、
 * その枝に入った人だけが行き止まりになり、提出も出来ないまま気付かれない。
 */
export async function setSurvey(input: unknown): Promise<SurveyDef> {
  const validated = surveyDef.parse(input);
  const bad = problems(validated);
  if (bad.length) throw new Error(bad.join(" / "));
  await writeDef(SURVEYS, validated.id, validated, `アンケートを保存: ${validated.label}`);
  return validated;
}

export async function deleteSurvey(id: string): Promise<void> {
  await removeDef(SURVEYS, id, `アンケートを削除: ${id}`);
}

/** 一斉送信の宛先を保存する。 */
export async function setBroadcast(input: unknown): Promise<BroadcastDef> {
  const validated = broadcastDef.parse(input);
  await writeDef(BROADCASTS, validated.id, validated, `一斉送信の宛先を保存: ${validated.label}`);
  return validated;
}

export async function deleteBroadcast(id: string): Promise<void> {
  await removeDef(BROADCASTS, id, `一斉送信の宛先を削除: ${id}`);
}
