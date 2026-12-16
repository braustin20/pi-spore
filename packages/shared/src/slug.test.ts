import { describe, expect, it } from "vitest";
import { slugify } from "./slug.js";

describe("slugify", () => {
  it.each([
    ["Fix the Crafting Recipe UI!", undefined, "fix-the-crafting-recipe-ui"],
    ["  Café — déjà vu  ", undefined, "cafe-deja-vu"],
    [`${"a".repeat(39)} b c`, 40, "a".repeat(39)],
    ["!!!", undefined, "work"],
  ])("makes a slug of %j (max %s)", (text, max, expected) => {
    expect(slugify(text, max)).toBe(expected);
  });
});
