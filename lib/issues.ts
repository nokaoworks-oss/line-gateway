/**
 * CI が出す 1 件の形。
 *
 * 基盤の検証も、用途特化の機能（LINE 窓口など）の検証も同じ形で返す。
 * 機能ごとに違う形にすると画面側に分岐が増えるうえ、
 * 「原因」と「直し方」を書かない報告が混ざるようになる ――
 * 直し方の無い CI は、落ちても誰も直せない。
 */
export type CIIssue = { message: string; cause?: string; fix?: string };

/** 検証 1 項目の結果。 */
export type CheckResult = {
  name: string;
  ok: boolean;
  detail: string;
  issues?: CIIssue[];
  ms?: number;
};
