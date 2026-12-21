import crypto from "crypto";

import { AppError } from "../../shared/errors/app-error";
import { asList, asObject, oneOf, optionalText, optionalWholeNumber, requiredText, someOf, wholeNumber, type Input } from "./input";

/**
 * Sizes and choices of a meal, and the one place their price is worked out.
 * The screens show prices, but only what `priceSelection` returns is charged.
 */
export const GROUP_KINDS = ["PROTEIN", "SWALLOW", "SPICE", "SIDE", "PACKAGING", "OTHER"] as const;
export type GroupKind = (typeof GROUP_KINDS)[number];

export interface MealSize {
  id: string;
  label: string;
  priceInCents: number;
  /** How much of the day's limit one of these uses. */
  portions: number;
  available: boolean;
}
export interface MealOption {
  id: string;
  label: string;
  priceInCents: number;
  /** Prices for particular sizes, when an extra costs more on a bigger pot. */
  priceBySize: Record<string, number>;
  allergens: string[];
  portions: number;
  available: boolean;
  /** Options that can't be chosen together with this one. */
  notWith: string[];
}
export interface MealGroup {
  id: string;
  name: string;
  kind: GroupKind;
  min: number;
  max: number;
  options: MealOption[];
}
export interface MealChoices {
  sizes: MealSize[];
  groups: MealGroup[];
}

const MAX_PRICE = 100_000_000;
const newId = () => crypto.randomBytes(5).toString("hex");
const idOf = (value: unknown): string => (typeof value === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(value) ? value : newId());

function unique(ids: string[], label: string): void {
  if (new Set(ids).size !== ids.length) throw new AppError(`${label} are not valid. Add them again.`, 400);
}
function distinctNames(names: string[], message: string): void {
  if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) throw new AppError(message, 400);
}

export function parseChoices(raw: { sizes?: unknown; groups?: unknown }, allergenKeys: readonly string[]): MealChoices {
  const sizes = asList(raw.sizes, "Sizes", 12).map((entry): MealSize => {
    const size = asObject(entry, "Size");
    return {
      id: idOf(size.id),
      label: requiredText(size.label, "Size name", 40),
      priceInCents: wholeNumber(size.priceInCents, "Price", 1, MAX_PRICE),
      portions: size.portions === undefined ? 1 : wholeNumber(size.portions, "Portions", 1, 200),
      available: size.available !== false,
    };
  });
  if (sizes.length === 0) throw new AppError("Add at least one size with a price", 400);
  unique(sizes.map((size) => size.id), "Sizes");
  distinctNames(sizes.map((size) => size.label), "Two sizes have the same name");

  const groups = asList(raw.groups, "Choices", 10).map((entry): MealGroup => {
    const group = asObject(entry, "Choice");
    const name = requiredText(group.name, "Choice name", 60);
    const options = asList(group.options, name, 30).map((item): MealOption => {
      const option = asObject(item, "Option");
      const label = requiredText(option.label, "Option name", 60);
      const priceBySize: Record<string, number> = {};
      if (option.priceBySize !== undefined && option.priceBySize !== null) {
        for (const [sizeId, price] of Object.entries(asObject(option.priceBySize, "Prices by size") as Input)) {
          // A price for a size that has since been removed is dropped.
          if (sizes.some((size) => size.id === sizeId)) priceBySize[sizeId] = wholeNumber(price, `Price of ${label}`, 0, MAX_PRICE);
        }
      }
      return {
        id: idOf(option.id),
        label,
        priceInCents: optionalWholeNumber(option.priceInCents, `Price of ${label}`, 0, MAX_PRICE) ?? 0,
        priceBySize,
        allergens: someOf(option.allergens, "allergen", allergenKeys),
        portions: optionalWholeNumber(option.portions, "Portions", 0, 200) ?? 0,
        available: option.available !== false,
        notWith: asList(option.notWith, "Options", 30).filter((id): id is string => typeof id === "string"),
      };
    });
    if (options.length === 0) throw new AppError(`Add at least one option to "${name}"`, 400);
    distinctNames(options.map((option) => option.label), `Two options in "${name}" have the same name`);
    const max = wholeNumber(group.max ?? 1, `Most choices in "${name}"`, 1, options.length);
    const min = wholeNumber(group.min ?? 0, `Fewest choices in "${name}"`, 0, max);
    return { id: idOf(group.id), name, kind: oneOf(group.kind ?? "OTHER", "kind of choice", GROUP_KINDS), min, max, options };
  });
  unique(groups.map((group) => group.id), "Choices");
  const optionIds = groups.flatMap((group) => group.options.map((option) => option.id));
  unique(optionIds, "Options");
  for (const group of groups) for (const option of group.options) option.notWith = option.notWith.filter((id) => id !== option.id && optionIds.includes(id));
  return { sizes, groups };
}

/** Rows saved by parseChoices, read back. */
export function readChoices(row: { sizes: unknown; groups: unknown }): MealChoices {
  return { sizes: row.sizes as MealSize[], groups: row.groups as MealGroup[] };
}

export function fromPrice(sizes: MealSize[]): number {
  const open = sizes.filter((size) => size.available);
  return Math.min(...(open.length > 0 ? open : sizes).map((size) => size.priceInCents));
}

export interface MealSelection { sizeId: string; optionIds: string[] }
export interface PricedSelection {
  unitInCents: number;
  /** Portions of the day's limit used by one of these. */
  portions: number;
  size: { id: string; label: string; priceInCents: number };
  choices: { group: string; kind: GroupKind; optionId: string; label: string; priceInCents: number }[];
  /** From the options chosen; the meal's own allergens are added by the caller. */
  optionAllergens: string[];
}

const changed = (message: string) => new AppError(message, 409, undefined, "MEAL_CHOICE_UNAVAILABLE");

export function priceSelection(title: string, choices: MealChoices, selection: MealSelection): PricedSelection {
  const size = choices.sizes.find((entry) => entry.id === selection.sizeId);
  if (!size) throw changed(`Choose a size for ${title}`);
  if (!size.available) throw changed(`${title} in ${size.label} is sold out`);
  const chosen = new Set(selection.optionIds);
  if (chosen.size !== selection.optionIds.length) throw changed(`Choose again for ${title}`);
  const known = new Set(choices.groups.flatMap((group) => group.options.map((option) => option.id)));
  if ([...chosen].some((id) => !known.has(id))) throw changed(`The choices for ${title} have changed. Choose again.`);

  const picked: { group: MealGroup; option: MealOption }[] = [];
  for (const group of choices.groups) {
    const options = group.options.filter((option) => chosen.has(option.id));
    const soldOut = options.find((option) => !option.available);
    if (soldOut) throw changed(`${soldOut.label} is sold out`);
    if (options.length < group.min) throw changed(group.min === 1 ? `${group.name}: choose one for ${title}` : `${group.name}: choose at least ${group.min} for ${title}`);
    if (options.length > group.max) throw changed(`${group.name}: choose up to ${group.max} for ${title}`);
    picked.push(...options.map((option) => ({ group, option })));
  }
  for (const { option } of picked) {
    const clash = picked.find((other) => option.notWith.includes(other.option.id));
    if (clash) throw changed(`${option.label} and ${clash.option.label} can't be ordered together`);
  }
  const priceOf = (option: MealOption) => option.priceBySize[size.id] ?? option.priceInCents;
  return {
    unitInCents: size.priceInCents + picked.reduce((sum, { option }) => sum + priceOf(option), 0),
    portions: size.portions + picked.reduce((sum, { option }) => sum + option.portions, 0),
    size: { id: size.id, label: size.label, priceInCents: size.priceInCents },
    choices: picked.map(({ group, option }) => ({ group: group.name, kind: group.kind, optionId: option.id, label: option.label, priceInCents: priceOf(option) })),
    optionAllergens: [...new Set(picked.flatMap(({ option }) => option.allergens))],
  };
}
