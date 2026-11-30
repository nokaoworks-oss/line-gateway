import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function generateId(prefix: string, length = 6): string {
  return `${prefix}${Math.random().toString(36).slice(2, 2 + length)}`;
}
