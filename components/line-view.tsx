"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Send, RotateCcw, AlertTriangle, Users, MessageCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { StyledSelect } from "@/components/ui/styled-select";
import { generateId } from "@/lib/utils";
import { MULTI_SEP } from "@/lib/condition";
import { nextStep } from "@/lib/flow";
import { normalizeAnswer } from "@/lib/answer";
import { back, type Answers } from "@/lib/survey";
import {
  renderQuestion,
  renderReview,
  decodePostback,
  choiceLabel,
  type Choice,
  type LineMessage,
} from "@/lib/render";
import type { SurveyDef } from "@/lib/schema";
import type { CIIssue } from "@/lib/issues";

/**
 * LINE 窓口の管理画面（用途特化の UI）。
 *
 * ここは基盤（スキーマ駆動の画面）では描けない部分だけを受け持つ。
 * LINE には LINE の見え方があり、「クイックリプライは 13 個まで」
 * 「選択肢が多いと頁送りになる」「日付は日時選択になる」といった制約が
 * そのまま住民の体験になる。これは定義を表形式で見ても分からない。
 *
 * だからプレビューは **実機と同じ関数**で動かす（`nextStep` / `renderQuestion` /
 * `normalizeAnswer`）。画面用に流れを書き直すと、職員が確認した流れと
 * 住民が見る流れが食い違う ―― 食い違うプレビューは無いより悪い。
 * これらは純関数なのでブラウザでそのまま動く（サーバ往復なし＝打合せの速さに付いていける）。
 */

type Loaded = {
  surveys: SurveyDef[];
  choices: Record<string, Record<string, Choice[]>>;
  optionErrors: Record<string, Record<string, string>>;
  problems: Record<string, string[]>;
  issues: CIIssue[];
  datasets: { id: string; name: string; columns: string[] }[];
};

type Target = {
  id: string;
  label: string;
  description: string;
  count: number;
  problem?: string;
};
type Run = {
  id: string;
  broadcast: string;
  text: string;
  total: number;
  sent: number;
  failed: number;
  startedAt: string;
  detail: string;
};

export function LineView() {
  const [tab, setTab] = useState<"desk" | "broadcast">("desk");
  return (
    <div className="p-6 space-y-4">
      <div>
        <h1 className="text-lg font-semibold tracking-tight">LINE 窓口</h1>
        <p className="text-sm text-muted-foreground mt-1">
          住民が LINE で手続きをする窓口。平時はアンケート・予約、有事は被災者支援の受付に使う。
          回答は基盤のデータセットに入るので、そのまま業務アプリ・帳票・パイプラインで扱える。
        </p>
      </div>

      <div className="flex gap-1 border-b">
        {(
          [
            ["desk", "窓口（アンケート・予約）", MessageCircle],
            ["broadcast", "一斉送信", Users],
          ] as const
        ).map(([k, label, Icon]) => (
          <button
            key={k}
            onClick={() => setTab(k)}
            className={`-mb-px inline-flex items-center gap-2 border-b-2 px-3 py-2 text-sm ${
              tab === k
                ? "border-primary font-medium"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            <Icon className="size-4" />
            {label}
          </button>
        ))}
      </div>

      {tab === "desk" ? <Desk /> : <Broadcast />}
    </div>
  );
}

/* ───────────────────────── 窓口 ───────────────────────── */

function Desk() {
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState("");

  useEffect(() => {
    fetch("/api/line/surveys")
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json()).error ?? `取得できません (${r.status})`);
        return r.json() as Promise<Loaded>;
      })
      .then((d) => {
        setData(d);
        setPicked((p) => p || (d.surveys[0]?.id ?? ""));
      })
      .catch((e) => setError(e instanceof Error ? e.message : "取得できません"));
  }, []);

  if (error) return <Note kind="error">{error}</Note>;
  if (!data) return <Spinner />;

  if (data.surveys.length === 0)
    return (
      <div className="space-y-3">
        <Note kind="info">
          窓口の定義がまだありません。<code>defs/surveys/*.json</code> に 1 本置くと
          ここに出ます（書き方は docs/line/index.md）。
        </Note>
        <p className="text-sm text-muted-foreground">
          回答を書く入れ物（取込元データセット）が先に必要です。いまある入れ物:{" "}
          {data.datasets.length === 0
            ? "なし"
            : data.datasets.map((d) => d.name).join("、")}
        </p>
      </div>
    );

  const def = data.surveys.find((s) => s.id === picked) ?? data.surveys[0];
  const issues = data.issues.filter((i) => i.message.startsWith(`${def.id}:`) || i.message.startsWith(`${def.id}.`));

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
      <div className="space-y-4 min-w-0">
        <div className="flex items-center gap-2">
          <StyledSelect
            value={def.id}
            onChange={setPicked}
            className="max-w-xs"
            options={data.surveys.map((s) => [s.id, s.label])}
          />
          {def.unique.length > 0 && (
            <span className="rounded bg-muted px-2 py-1 text-xs">
              予約（{def.unique.join("、")}は 1 人だけ）
            </span>
          )}
        </div>

        {data.problems[def.id]?.length > 0 && (
          <Note kind="error">
            定義に問題があります（住民が行き止まりになります）
            <ul className="mt-1 list-disc pl-5">
              {data.problems[def.id].map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          </Note>
        )}

        {issues.length > 0 && (
          <Note kind="error">
            {issues.map((i) => (
              <div key={i.message} className="space-y-0.5">
                <div className="font-medium">{i.message}</div>
                {i.cause && <div className="text-xs">{i.cause}</div>}
                {i.fix && <div className="text-xs">→ {i.fix}</div>}
              </div>
            ))}
          </Note>
        )}

        <Questions def={def} data={data} />
      </div>

      {/* 定義を切り替えたら作り直す。効果で state を消すと、描画のあとに
          もう一度描画が走る（React の set-state-in-effect） */}
      <Simulator key={def.id} def={def} choices={data.choices[def.id] ?? {}} />
    </div>
  );
}

/** 定義の中身を、聞く順と分岐が読める形で並べる。 */
function Questions({ def, data }: { def: SurveyDef; data: Loaded }) {
  const labelOf = (id: string) => def.questions.find((q) => q.id === id)?.label ?? id;
  const INPUT: Record<string, string> = {
    text: "文字",
    number: "数字",
    date: "日付",
    select: "選択肢",
    image: "写真",
  };
  return (
    <div className="rounded-lg border divide-y">
      <div className="px-3 py-2 text-sm font-medium">
        質問 {def.questions.length} 問 ／ 回答先「
        {data.datasets.find((d) => d.id === def.dataset)?.name ?? def.dataset}」
      </div>
      {def.questions.map((q, i) => {
        const ch = data.choices[def.id]?.[q.id] ?? [];
        const err = data.optionErrors[def.id]?.[q.id];
        return (
          <div key={q.id} className="px-3 py-2 text-sm space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-muted-foreground tabular-nums">{i + 1}</span>
              <span className="font-medium">{q.label}</span>
              <span className="rounded bg-muted px-1.5 text-xs">{INPUT[q.input] ?? q.input}</span>
              {q.required && <span className="text-xs text-muted-foreground">必須</span>}
              <span className="text-xs text-muted-foreground">→ 列 {q.column}</span>
            </div>
            {q.input === "select" && (
              <div className="text-xs text-muted-foreground">
                選択肢 {ch.length} 個
                {ch.length > 12 && "（13 個を超えるので頁送りになります）"}
                {q.optionsFrom && `／マスタ「${q.optionsFrom.dataset}」から`}
              </div>
            )}
            {err && <div className="text-xs text-destructive">選択肢が作れません: {err}</div>}
            {q.next.length > 0 && (
              <ul className="text-xs text-muted-foreground list-disc pl-5">
                {q.next.map((b, k) => (
                  <li key={k}>
                    {b.when
                      .map((c) => `${labelOf(c.attribute)} が ${c.value || "（空）"}`)
                      .join(b.match === "any" ? " または " : " かつ ")}
                    {" → "}
                    {b.to ? labelOf(b.to) : "ここで終わり"}
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * LINE のトーク画面を、実機と同じ関数で動かす。
 *
 * 2 つの試し方を 1 つの画面に載せている。
 *  - **下書きの確認**（既定）: 純関数だけで動く。保存も書き込みもしないので、
 *    定義をいじりながら何度でも試せる。
 *  - **通しテスト**: 住民から来たのと同じイベントを本物の経路（`handle`）に流す。
 *    受付番号の採番・予約の枠の取り合い・回答の行が増えることまで試せる。
 *
 * 分けているのは、**書き込みを伴う試行を既定にしない**ため。
 * 定義を直すたびに台帳へ行が増えるのでは、気軽に試せない。
 */
function Simulator({ def, choices }: { def: SurveyDef; choices: Record<string, Choice[]> }) {
  const [live, setLive] = useState(false);
  // 画面ごとに違う値。別の職員が同時に試しても会話が混ざらない
  const [session] = useState(() => generateId("sim", 10));
  const [answers, setAnswers] = useState<Answers>({});
  const [stage, setStage] = useState<"asking" | "review">("asking");
  const [page, setPage] = useState(0);
  const [typed, setTyped] = useState("");
  const [issues, setIssues] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [recorded, setRecorded] = useState<Answers | null>(null);
  // 複数選択の「選び終わった」を押すまでの途中の値（下書きの確認のときだけ使う。
  // 通しテストでは本物の経路が預かっている）
  const [picking, setPicking] = useState<{ question: string; values: string[] } | null>(null);

  const botTurn = useCallback(
    (
      a: Answers,
      st: "asking" | "review",
      pg: number,
      pk?: { question: string; values: string[] } | null,
      repeat?: boolean,
    ) => {
      const step = nextStep(def, a, st);
      if (step.kind === "submit")
        return {
          messages: [
            {
              type: "text" as const,
              text: `${def.thanks}\n\n受付番号: ${def.receiptPrefix}0001\n（下書きの確認なので、記録はされていません）`,
            },
          ],
          issues: [] as string[],
        };
      if (step.kind === "review")
        return {
          messages: renderReview(def, step.path, step.kept, (q, v) =>
            choiceLabel(q, v, choices[q.id]),
          ),
          issues: [] as string[],
        };
      const r = renderQuestion(def, step.question, {
        choices: choices[step.question.id] ?? step.question.options,
        page: pg,
        canGoBack: step.canGoBack,
        picked: pk?.question === step.question.id ? pk.values : [],
        repeat,
      });
      return { messages: r.messages, issues: r.issues };
    },
    [def, choices],
  );

  const [log, setLog] = useState<Bubble[]>(() =>
    botTurn({}, "asking", 0).messages.map((m) => bubble("left", m)),
  );

  const pushBot = (messages: LineMessage[]) =>
    setLog((l) => [...l, ...messages.map((m) => bubble("left", m))]);

  const post = useCallback(
    async (event: SimEvent): Promise<SimReply> => {
      const r = await fetch("/api/line/simulate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session, event }),
      });
      const d = (await r.json()) as SimReply & { error?: string };
      if (!r.ok) throw new Error(d.error ?? `試せません (${r.status})`);
      return d;
    },
    [session],
  );

  const restart = async () => {
    setAnswers({});
    setStage("asking");
    setPage(0);
    setTyped("");
    setIssues([]);
    setRecorded(null);
    setPicking(null);
    if (!live) {
      const t = botTurn({}, "asking", 0);
      setLog(t.messages.map((m) => bubble("left", m)));
      setIssues(t.issues);
      return;
    }
    setBusy(true);
    try {
      await post({ kind: "restart" });
      // 実機は手続きの名前を送ると始まる。通しテストも同じ入口から始める
      const d = await post({ kind: "text", text: def.label });
      setLog([
        bubble("right", { type: "text", text: def.label }),
        ...d.messages.map((m) => bubble("left", m)),
      ]);
      setRecorded(d.thread?.answers ?? {});
    } catch (e) {
      setLog([
        bubble("left", {
          type: "text",
          text: e instanceof Error ? e.message : "試せませんでした",
        }),
      ]);
    } finally {
      setBusy(false);
    }
  };

  /** 住民の操作を 1 つ流す。下書きと通しテストで入口を 1 つにしておく。 */
  const act = async (event: SimEvent, label: string) => {
    setLog((l) => [...l, bubble("right", { type: "text", text: label })]);

    if (live) {
      setBusy(true);
      try {
        const d = await post(event);
        pushBot(d.messages);
        setRecorded(d.thread?.answers ?? {});
      } catch (e) {
        pushBot([{ type: "text", text: e instanceof Error ? e.message : "試せませんでした" }]);
      } finally {
        setBusy(false);
      }
      return;
    }

    const step = nextStep(def, answers, stage);
    let nextAnswers = answers;
    let nextStage = stage;
    let nextPage = page;

    if (event.kind === "text") {
      if (step.kind !== "ask") return;
      const norm = normalizeAnswer(step.question, event.text, choices[step.question.id]);
      if (!norm.ok) return pushBot([{ type: "text", text: norm.message }]);
      nextAnswers = { ...step.kept, [step.question.id]: norm.value };
      nextPage = 0;
    } else if (event.kind === "postback") {
      const p = decodePostback(event.data);
      if (!p) return;
      if (p.kind === "page") nextPage = p.page;
      else if (p.kind === "back") {
        nextAnswers = back(def, answers);
        nextStage = "asking";
        nextPage = 0;
      } else if (p.kind === "cancel") return restart();
      else if (p.kind === "submit") nextStage = "review";
      else if (p.kind === "skip") {
        if (step.kind !== "ask") return;
        nextAnswers = { ...step.kept, [step.question.id]: "" };
        nextPage = 0;
      } else if (p.kind === "pick") {
        if (step.kind !== "ask") return;
        const now = picking?.question === step.question.id ? picking.values : [];
        const values = now.includes(p.value)
          ? now.filter((v) => v !== p.value)
          : [...now, p.value];
        const pk = { question: step.question.id, values };
        setPicking(pk);
        const turn = botTurn(answers, stage, page, pk, true);
        pushBot(turn.messages);
        setIssues(turn.issues);
        return;
      } else if (p.kind === "done") {
        if (step.kind !== "ask") return;
        const values = picking?.question === step.question.id ? picking.values : [];
        if (values.length === 0 && step.question.required) {
          pushBot([{ type: "text", text: "1 つ以上選んでください。" }]);
          return;
        }
        nextAnswers = { ...step.kept, [step.question.id]: values.join(MULTI_SEP) };
        nextPage = 0;
        setPicking(null);
      } else {
        if (step.kind !== "ask") return;
        nextAnswers = {
          ...step.kept,
          [step.question.id]: event.picked ?? (p.kind === "answer" ? p.value : ""),
        };
        nextPage = 0;
        setPicking(null);
      }
    } else if (event.kind === "location") {
      if (step.kind !== "ask" || step.question.input !== "location")
        return pushBot([{ type: "text", text: "恐れ入りますが、文字でご回答ください。" }]);
      nextAnswers = {
        ...step.kept,
        [step.question.id]: `${event.latitude},${event.longitude}`,
      };
      nextPage = 0;
    } else {
      if (step.kind !== "ask" || step.question.input !== "image")
        return pushBot([{ type: "text", text: "恐れ入りますが、文字でご回答ください。" }]);
      nextAnswers = { ...step.kept, [step.question.id]: "（写真）" };
      nextPage = 0;
    }

    setAnswers(nextAnswers);
    setStage(nextStage);
    setPage(nextPage);
    const t = botTurn(nextAnswers, nextStage, nextPage, null);
    pushBot(t.messages);
    setIssues(t.issues);
  };

  const onTap = (a: Action) => {
    if (a.type === "postback")
      return void act({ kind: "postback", data: a.data }, a.displayText ?? a.label);
    if (a.type === "datetimepicker") {
      // 実機では利用者がピッカーで選ぶ。ここは今日を入れて先に進める
      const today = new Date().toISOString().slice(0, 10);
      return void act({ kind: "postback", data: a.data, picked: today }, today);
    }
    if (a.type === "location")
      // 実機では利用者が地図から選ぶ。ここは市役所あたりの座標を入れて進める
      return void act({ kind: "location", latitude: 35.6895, longitude: 139.6917 }, "（位置情報を送信）");
    // カメラ・アルバムは実機のみ。写真を送った体で進める
    return void act({ kind: "file" }, "（写真を送信）");
  };

  const onSend = () => {
    const t = typed.trim();
    if (t === "" || busy) return;
    setTyped("");
    void act({ kind: "text", text: t }, t);
  };

  const lastQr = [...log].reverse().find((b) => b.side === "left" && b.qr)?.qr;
  const shown = live ? recorded : nextStep(def, answers, stage).kept;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="text-sm font-medium">LINE のトーク画面</span>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs">
            <input
              type="checkbox"
              checked={live}
              onChange={(e) => {
                setLive(e.target.checked);
                setLog([]);
                setRecorded(null);
                setAnswers({});
                setStage("asking");
                setPage(0);
                setIssues([]);
                setPicking(null);
              }}
            />
            本番と同じ経路で試す
          </label>
          <Button variant="ghost" size="sm" onClick={() => void restart()} disabled={busy}>
            <RotateCcw className="size-3.5 mr-1" />
            最初から
          </Button>
        </div>
      </div>

      {live && (
        <Note kind="error">
          住民から来たのと同じイベントを本物の経路に流します。
          <strong>基盤（FDE_moc）のデータに実際に書き込みます</strong>
          （受付番号が採番され、行が増えます）。本番を汚したくないときは、基盤側で
          ブランチを切り替えてから試してください。テストの回答者は <code>TEST-</code>{" "}
          で始まる ID なので、一斉送信の宛先には入りません。
        </Note>
      )}

      {issues.length > 0 && (
        <Note kind="error">
          {issues.map((m) => (
            <div key={m}>{m}</div>
          ))}
        </Note>
      )}

      {/* LINE のトークに寄せる。見え方そのものが住民の体験なので、
          一覧や表ではなく実際の並びで確かめられるようにする */}
      <div className="overflow-hidden rounded-xl border">
        <div className="flex items-center gap-2 border-b bg-muted/60 px-3 py-2 text-xs">
          <span className="grid size-5 place-items-center rounded-full bg-[#06C755] text-[10px] font-bold text-white">
            公
          </span>
          <span className="font-medium">LINE公式アカウント</span>
          <span className="text-muted-foreground">{live ? "通しテスト" : "下書きの確認"}</span>
          {busy && <Loader2 className="size-3 animate-spin" />}
        </div>

        <div className="flex h-[420px] flex-col-reverse gap-2 overflow-y-auto bg-[#8aa7c3]/25 p-3">
          {[...log].reverse().map((b, i) => (
            <Row key={log.length - i} b={b} />
          ))}
        </div>

        {lastQr && (
          <div className="flex gap-1.5 overflow-x-auto border-t bg-background/60 px-3 py-2">
            {lastQr.items.map((it, i) => (
              <button
                key={i}
                onClick={() => onTap(it.action)}
                disabled={busy}
                title={"data" in it.action ? it.action.data : it.action.type}
                className="shrink-0 rounded-full border border-[#06C755] px-3 py-1 text-xs text-[#06C755] hover:bg-[#06C755]/10 disabled:opacity-50"
              >
                {it.action.label}
              </button>
            ))}
          </div>
        )}

        <div className="flex gap-1.5 border-t p-2">
          <Input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && onSend()}
            placeholder="住民として入力してみる"
            className="h-8 text-sm"
            disabled={busy}
          />
          <Button size="sm" className="h-8" onClick={onSend} disabled={busy}>
            <Send className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="rounded-lg border p-3 text-xs space-y-1">
        <div className="font-medium">
          {live ? "いま記録されている内容（進行中）" : "いま記録される内容"}
        </div>
        {!shown || Object.keys(shown).length === 0 ? (
          <div className="text-muted-foreground">まだありません</div>
        ) : (
          Object.entries(shown).map(([id, v]) => {
            const q = def.questions.find((x) => x.id === id);
            return (
              <div key={id} className="flex gap-2">
                <span className="text-muted-foreground">{q?.column ?? id}</span>
                <span className="font-mono">{v === "" ? "（空）" : v}</span>
              </div>
            );
          })
        )}
        <div className="text-muted-foreground pt-1">
          経路から外れた回答はここに出ません（＝提出もされません）。
        </div>
      </div>
    </div>
  );
}

/** トークに積む 1 件。クイックリプライはメッセージに付いたまま持ち回る。 */
type Bubble = { side: "left" | "right"; text: string; qr?: LineMessage["quickReply"] };
const bubble = (side: "left" | "right", m: LineMessage): Bubble => ({
  side,
  text: m.text,
  ...(m.quickReply ? { qr: m.quickReply } : {}),
});

/** 画面から流すイベント（`app/api/line/simulate` の入力と同じ形）。 */
type SimEvent =
  | { kind: "text"; text: string }
  | { kind: "postback"; data: string; picked?: string }
  | { kind: "file" }
  | { kind: "location"; latitude: number; longitude: number; address?: string }
  | { kind: "restart" };
type SimReply = { messages: LineMessage[]; thread: { answers: Answers } | null };
type Action = NonNullable<LineMessage["quickReply"]>["items"][number]["action"];

function Row({ b }: { b: Bubble }) {
  return (
    <div className={b.side === "right" ? "flex justify-end" : "flex justify-start"}>
      <div
        className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-3 py-2 text-sm shadow-sm ${
          b.side === "right" ? "bg-[#06C755] text-white" : "bg-background"
        }`}
      >
        {b.text}
      </div>
    </div>
  );
}

/* ───────────────────────── 一斉送信 ───────────────────────── */

function Broadcast() {
  const [targets, setTargets] = useState<Target[] | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [quota, setQuota] = useState<{ limit: number | null; used: number } | null>(null);
  const [picked, setPicked] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ kind: "error" | "ok"; text: string } | null>(null);
  const [confirming, setConfirming] = useState(false);

  const load = useCallback(() => {
    fetch("/api/line/broadcast")
      .then((r) => r.json())
      .then((d) => {
        setTargets(d.targets ?? []);
        setRuns(d.runs ?? []);
        setQuota(d.quota ?? null);
        setPicked((p) => p || (d.targets?.[0]?.id ?? ""));
      })
      .catch(() => setTargets([]));
  }, []);

  useEffect(load, [load]);

  const target = targets?.find((t) => t.id === picked);

  const send = async () => {
    if (!target) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await fetch("/api/line/broadcast", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          broadcast: target.id,
          text,
          // 画面に出ていた件数を渡す。送信の瞬間に増えていたらサーバが止める
          expectedCount: target.count,
        }),
      });
      const d = await r.json();
      if (!r.ok) {
        setNote({ kind: "error", text: d.error ?? `送信できません (${r.status})` });
        load();
        return;
      }
      setNote({
        kind: d.ok ? "ok" : "error",
        text: d.ok
          ? `${d.run.sent} 件に送信しました。`
          : `${d.run.sent} 件送信、${d.run.failed} 件届きませんでした（${d.run.detail}）`,
      });
      setText("");
      load();
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  if (!targets) return <Spinner />;

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <div className="space-y-3 min-w-0">
        <Note kind="info">
          送信は取り消せません。宛先は <strong>窓口で回答して LINE の ID が記録された人</strong>
          だけです（友だち全員には送れません）。
          {quota && (
            <>
              {" "}
              今月の送信数: {quota.used}
              {quota.limit === null ? "（上限なし）" : ` / ${quota.limit}`}
            </>
          )}
        </Note>

        {targets.length === 0 ? (
          <Note kind="info">
            宛先の定義がまだありません。<code>defs/broadcasts/*.json</code> に置くと
            ここに出ます。
          </Note>
        ) : (
          <>
            <div className="space-y-1">
              <label className="text-sm font-medium">宛先</label>
              <StyledSelect
                value={picked}
                onChange={setPicked}
                options={targets.map((t) => [t.id, `${t.label}（${t.count} 件）`])}
              />
              {target?.description && (
                <p className="text-xs text-muted-foreground">{target.description}</p>
              )}
              {target?.problem && <Note kind="error">{target.problem}</Note>}
            </div>

            <div className="space-y-1">
              <label className="text-sm font-medium">本文</label>
              <Textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={6}
                maxLength={5000}
                placeholder="例: 本日 15 時より中央公民館で給水を行います。"
              />
              <p className="text-xs text-muted-foreground">{text.length} / 5000 文字</p>
            </div>

            {note && <Note kind={note.kind === "ok" ? "info" : "error"}>{note.text}</Note>}

            {confirming ? (
              <div className="rounded-lg border border-destructive/50 p-3 space-y-2">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <AlertTriangle className="size-4 text-destructive" />
                  {target?.count} 件に送信します。取り消せません。
                </div>
                <div className="rounded bg-muted p-2 text-sm whitespace-pre-wrap">{text}</div>
                <div className="flex gap-2">
                  <Button size="sm" onClick={send} disabled={busy}>
                    {busy && <Loader2 className="size-3.5 mr-1 animate-spin" />}
                    送信する
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                    やめる
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                onClick={() => setConfirming(true)}
                disabled={!target || target.count === 0 || text.trim() === "" || !!target.problem}
              >
                <Send className="size-4 mr-1" />
                内容を確認する
              </Button>
            )}
          </>
        )}
      </div>

      <div className="space-y-2 min-w-0">
        <div className="text-sm font-medium">送った記録</div>
        {runs.length === 0 ? (
          <p className="text-sm text-muted-foreground">まだありません。</p>
        ) : (
          <div className="rounded-lg border divide-y">
            {runs.map((r) => (
              <div key={r.id} className="px-3 py-2 text-sm space-y-1">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span>{r.startedAt.replace("T", " ").slice(0, 16)}</span>
                  <span>{r.broadcast}</span>
                  <span className={r.failed > 0 ? "text-destructive" : ""}>
                    {r.sent} / {r.total} 件
                    {r.failed > 0 && `（${r.failed} 件届かず）`}
                  </span>
                </div>
                <div className="whitespace-pre-wrap">{r.text}</div>
                {r.detail && <div className="text-xs text-destructive">{r.detail}</div>}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/* ───────────────────────── 共通 ───────────────────────── */

function Spinner() {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="size-4 animate-spin" />
      読み込んでいます
    </div>
  );
}

function Note({
  kind,
  children,
}: {
  kind: "error" | "info";
  children: React.ReactNode;
}) {
  return (
    <div
      className={`rounded-lg border px-3 py-2 text-sm ${
        kind === "error"
          ? "border-destructive/50 text-destructive"
          : "bg-muted/50 text-muted-foreground"
      }`}
    >
      {children}
    </div>
  );
}
