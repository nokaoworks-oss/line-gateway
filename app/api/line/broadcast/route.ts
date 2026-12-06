import { NextResponse } from "next/server";
import { z } from "zod";
import { loadLineDefs } from "@/lib/defs";
import { audienceOf, runBroadcast, listRuns } from "@/lib/broadcast";
import { quota } from "@/lib/client";
import { withValidation, withRoute } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 一斉送信（職員向け）。
 *
 * 窓口（webhook）とは違い、こちらは **ログインした職員** が叩く経路なので
 * `withValidation` / `withRoute` を通す（＝入れる人の判定は共通部品に任せる）。
 *
 * GET で宛先ごとの件数と、今月の残り送信数、過去の記録を返す。
 * 送る前に件数を見せるのは、送信が取り消せないため ――
 * 「送る」を押す前に、何人に届くのかが画面に出ていないといけない。
 */
async function getRoute() {
  const { broadcasts } = await loadLineDefs();
  const targets = [];
  for (const b of broadcasts) {
    const a = await audienceOf(b);
    targets.push({
      id: b.id,
      label: b.label,
      description: b.description,
      count: a.ids.length,
      problem: a.problem,
    });
  }
  return NextResponse.json({
    targets,
    quota: await quota(),
    runs: await listRuns(),
  });
}

const sendInput = z.object({
  broadcast: z.string().min(1),
  text: z.string().min(1).max(5000),
  /**
   * 画面に出ていた宛先の件数。食い違っていたら送らない ――
   * 画面を開いたあとに回答が増えて、職員が見た数より多くに届くのを防ぐ。
   */
  expectedCount: z.number().int().nonnegative(),
});

export const POST = withValidation(sendInput, async (data) => {
  const { broadcasts } = await loadLineDefs();
  const def = broadcasts.find((b) => b.id === data.broadcast);
  if (!def) return NextResponse.json({ error: "宛先の定義がありません" }, { status: 404 });

  const a = await audienceOf(def);
  if (a.problem) return NextResponse.json({ error: a.problem }, { status: 409 });
  if (a.ids.length !== data.expectedCount)
    return NextResponse.json(
      {
        error: `宛先の件数が変わりました（画面: ${data.expectedCount} 件 / いま: ${a.ids.length} 件）。確認してからもう一度送信してください。`,
        count: a.ids.length,
      },
      { status: 409 },
    );

  const run = await runBroadcast(def, data.text, { audience: a });
  return NextResponse.json({ ok: run.failed === 0, run });
});

export const GET = withRoute(getRoute);
