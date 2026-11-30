import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, ".") } },
  test: {
    environment: "node",
    // ビルド成果物（.next/standalone）にはソースの複製が入る。除かないと
    // **古い複製のテストまで走る** ―― ソースを直したのに前の版が通り続ける。
    // 実際に .next 配下の複製が 3 本、本体と二重に実行されていた。
    exclude: ["**/node_modules/**", "**/.next/**", "**/.open-next/**", "**/dist/**"],
  },
});
