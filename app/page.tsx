import { redirect } from "next/navigation";

/** 画面は 1 つ（窓口の編集とテスト）。入口は /line に寄せる。 */
export default function Home() {
  redirect("/line");
}
