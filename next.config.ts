import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // コンテナ配布用: 実行に必要な依存だけを .next/standalone にまとめる
  output: "standalone",
  experimental: {
    // 脆弱性が公表されたらビルドを止めて知らせる（黙って古いまま出荷しない）
    agentUpgrade: "security",
  },
};

export default nextConfig;
