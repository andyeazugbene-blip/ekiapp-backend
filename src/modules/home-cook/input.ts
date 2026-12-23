import { AppError } from "../../shared/errors/app-error";

/** Small readers for request bodies. Each one names the field in plain words. */
export type Input = Record<string, unknown>;

export function asObject(value: unknown, label: string): Input {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError(`${label} is not valid`, 400);
  return value as Input;
}
export function asList(value: unknown, label: string, max: number): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new AppError(`${label} is not valid`, 400);
  if (value.length > max) throw new AppError(`${label}: you can add up to ${max}`, 400);
  return value;
}
export function optionalText(value: unknown, label: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new AppError(`${label} is not valid`, 400);
  const out = value.trim();
  if (out.length > max) throw new AppError(`${label} can have up to ${max} characters`, 400);
  return out || null;
}
export function requiredText(value: unknown, label: string, max: number): string {
  const out = optionalText(value, label, max);
  if (!out) throw new AppError(`${label} is required`, 400);
  return out;
}
export function wholeNumber(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new AppError(`${label} must be a whole number from ${min} to ${max}`, 400);
  }
  return value;
}
export function optionalWholeNumber(value: unknown, label: string, min: number, max: number): number | null {
  return value === undefined || value === null ? null : wholeNumber(value, label, min, max);
}
export function oneOf<T extends string>(value: unknown, label: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new AppError(`Choose a valid ${label}`, 400);
  return value as T;
}
export function someOf<T extends string>(value: unknown, label: string, allowed: readonly T[]): T[] {
  return [...new Set(asList(value, label, 100).map((entry) => oneOf(entry, label, allowed)))];
}

/** A calendar day such as 2026-12-24, checked to be real. */
export function dayText(value: unknown, label: string): string {
  const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new AppError(`${label} is not a valid date`, 400);
  return value as string;
}
export function clockText(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new AppError(`${label} must be a time such as 16:30`, 400);
  return value;
}
