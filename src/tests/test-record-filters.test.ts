/** `notTestOf("vendor")` on a table with no such relation compiles, passes mocked tests and fails on the real database. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(__dirname, "..");
const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !file.includes("tests"));
const models = new Map(Prisma.dmmf.datamodel.models.map((model) => [model.name.toLowerCase(), model]));

const uses = files.flatMap((file) => {
  const text = readFileSync(path.join(SRC, file), "utf8");
  return [...text.matchAll(/notTestOf\("(\w+)"\)/g)].flatMap((match) => {
    const table = [...text.slice(0, match.index).matchAll(/(?:prisma|tx|db)\.(\w+)\.(?:find|count|aggregate|groupBy)/g)].pop()?.[1];
    const lineStart = text.lastIndexOf("\n", match.index);
    // A filter kept in a typed variable for later has no table on its own line; the compiler checks those.
    if (!table || (/^\s*(const \w+ = )?(\.\.\.)?$/.test(text.slice(lineStart + 1, match.index)))) return [];
    return [{ where: `${file}: ${table}.${match[1]}`, table, relation: match[1] }];
  });
});

describe("filters that leave out demo records", () => {
  it("finds the filters", () => expect(uses.length).toBeGreaterThan(8));

  it.each(uses)("$where is a real relation", ({ table, relation }) => {
    const field = models.get(table.toLowerCase())?.fields.find((entry) => entry.name === relation);
    expect(field?.kind).toBe("object");
    expect(models.get(field!.type.toLowerCase())?.fields.some((entry) => entry.name === "isTest")).toBe(true);
  });
});
