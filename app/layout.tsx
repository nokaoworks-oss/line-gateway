import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { accessState } from "@/lib/auth";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "LINE 窓口",
};

/**
 * 画面は必ずリクエストごとに作る。
 *
 * ビルド時に焼き付けると、認証がある運用ではログインしていない状態の画面
 * （ログイン案内）が焼き付いて、誰も先に進めなくなる。
 */
export const dynamic = "force-dynamic";

/**
 * 画面側の関門。API 側は `lib/api.ts` が入口で落とすので、ここは
 * **人に理由を見せる**ための層でしかない（外しても他人のデータは出ない）。
 */
export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const access = await accessState();
  const site = process.env.DEPSMIND_SITE_URL ?? "";

  const gate = (title: string, message: string, label: string, href: string) => (
    <div className="flex min-h-full items-center justify-center p-8">
      <div className="max-w-md space-y-4 rounded-xl border border-slate-200 bg-white p-8 text-center">
        <h1 className="text-lg font-semibold text-slate-900">{title}</h1>
        <p className="text-sm leading-relaxed text-slate-600">{message}</p>
        {href ? (
          <a
            href={href}
            className="inline-block rounded-md bg-slate-900 px-4 py-2 text-sm text-white"
          >
            {label}
          </a>
        ) : null}
      </div>
    </div>
  );

  const body =
    access.kind === "login"
      ? gate(
          "ログインが必要です",
          "要件マップと同じアカウントで入ります。ログインしてから、もう一度開いてください。",
          "ログインへ",
          site ? `${site}/login` : "",
        )
      : access.kind === "plan"
        ? gate("このプランでは利用できません", access.reason, "プランを見る", site ? `${site}/pricing` : "")
        : access.kind === "unconfigured"
          ? gate(
              "職員の認証が設定されていません",
              "SUPABASE_URL と SUPABASE_ANON_KEY を設定して、入れ直してください。設定が無いまま開けておくと、一斉送信のように取り消せない操作が誰でも叩ける状態になります。",
              "",
              "",
            )
          : children;

  return (
    <html
      lang="ja"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full bg-slate-50">{body}</body>
    </html>
  );
}
