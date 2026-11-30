import * as React from "react";

import { cn } from "@/lib/utils";

/**
 * ボタン。
 *
 * 基盤（FDE_moc）の同名部品から **この画面で使う見た目だけ**を写したもの。
 * `class-variance-authority` と `radix-ui`（`asChild` のため）を連れてこないのは、
 * この画面が使うのは 2 種類の見た目だけで、依存 2 つの保守に見合わないため。
 * 見た目の値（class 文字列）は基盤と同じにしてあるので、並べても浮かない。
 */

const base =
  "inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent text-sm font-medium whitespace-nowrap transition-all outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

const variants = {
  default: "bg-primary text-primary-foreground hover:bg-primary/80",
  outline:
    "border-border bg-background hover:bg-muted hover:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50",
  ghost: "hover:bg-muted hover:text-foreground dark:hover:bg-muted/50",
  destructive:
    "bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20",
} as const;

const sizes = {
  default: "h-8 gap-1.5 px-2.5",
  sm: "h-7 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem] [&_svg:not([class*='size-'])]:size-3.5",
  icon: "size-8",
} as const;

export type ButtonProps = React.ComponentProps<"button"> & {
  variant?: keyof typeof variants;
  size?: keyof typeof sizes;
};

export function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: ButtonProps) {
  return (
    <button
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(base, variants[variant], sizes[size], className)}
      {...props}
    />
  );
}
