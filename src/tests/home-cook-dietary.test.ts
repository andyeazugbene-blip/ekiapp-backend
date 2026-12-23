import { describe, expect, it } from "vitest";
import { dietaryClash, readDietary } from "../modules/home-cook/dietary";
import { readRatingLink } from "../modules/home-cook/food-rules";

describe("dietary labels", () => {
  it("refuses a label the allergens contradict", () => {
    expect(dietaryClash("VEGAN", ["Milk"])).toBeTruthy();
    expect(() => readDietary(["VEGAN"], [], ["Milk"])).toThrow();
    expect(() => readDietary(["GLUTEN_FREE"], [], ["Cereals containing gluten"])).toThrow();
  });
  it("accepts labels that hold, and only known ones", () => {
    expect(readDietary(["VEGAN", "GLUTEN_FREE"], [], ["Sesame"])).toEqual(["VEGAN", "GLUTEN_FREE"]);
    expect(() => readDietary(["KETO"], [], [])).toThrow();
  });
  it("keeps only the labels that still hold when an older app sends none", () => {
    expect(readDietary(undefined, ["VEGAN", "GLUTEN_FREE"], ["Cereals containing gluten"])).toEqual(["VEGAN"]);
  });
});

describe("hygiene rating link", () => {
  it("opens the official site only", () => {
    expect(readRatingLink("https://ratings.food.gov.uk/business/1", "GB")).toBe("https://ratings.food.gov.uk/business/1");
    for (const link of ["https://ratings.food.gov.uk.evil.test/1", "http://ratings.food.gov.uk/1", "javascript:alert(1)", "https://ratings.food.gov.uk:8443/1"]) expect(() => readRatingLink(link, "GB")).toThrow();
    expect(() => readRatingLink("https://ratings.food.gov.uk/business/1", "US")).toThrow();
    expect(readRatingLink("", "GB")).toBeNull();
  });
});
