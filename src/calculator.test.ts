import { expect, test } from "bun:test";

import { ToolError } from "./tools/base";
import { calculate } from "./tools/calculator/service";
import { calculateTool } from "./tools/calculator/tool";

function errorOf(expression: string) {
  try {
    calculate({ expression });
  } catch (error) {
    expect(error).toBeInstanceOf(ToolError);
    expect((error as ToolError).code).toBe("validation_error");
    return (error as ToolError).message;
  }
  throw new Error(`Expected "${expression}" to fail`);
}

test.each([
  ["2 + 3 * 4", 14],
  ["(2 + 3) * 4", 20],
  ["10 - 4 - 3", 3],
  ["100 / 10 / 2", 5],
  ["2 ^ 3 ^ 2", 512],
  ["2 ** 10", 1024],
  ["-2 ^ 2", -4],
  ["(-2) ^ 2", 4],
  ["2 ^ -1", 0.5],
  ["2 * -3", -6],
  ["3 - -2", 5],
  ["1.5e3 + .5", 1500.5],
  ["2E-2", 0.02],
  ["6 × 7 ÷ 2 − 1", 20],
  ["0 * -5", 0],
])("evaluates %s", (expression, expected) => {
  expect(calculate({ expression })).toEqual({ expression, result: expected });
});

test.each([
  ["0.1 + 0.2", 0.3],
  ["0.1 + 0.2 - 0.3", 0],
  ["1.1 * 3", 3.3],
  ["sin(pi)", 0],
  ["cos(pi / 2)", 0],
  ["sin(1e-20)", 1e-20],
  ["floor(0.57 * 100)", 57],
  ["round(1.005, 2)", 1.01],
  ["0.3 % 0.1", 0],
  ["9007199254740991 - 9007199254740990", 1],
])("removes float noise from %s", (expression, expected) => {
  expect(calculate({ expression }).result).toBe(expected);
});

test.each([
  ["sqrt(16) + abs(-3)", 7],
  ["round(-2.5)", -3],
  ["round(3.14159, 2)", 3.14],
  ["floor(-1.5) + ceil(1.2)", 0],
  ["min(3, 1, 2) + max(4, 9)", 10],
  ["ln(e) + log10(1000)", 4],
  ["tan(0) + PI - pi", 0],
])("supports functions in %s", (expression, expected) => {
  expect(calculate({ expression }).result).toBe(expected);
});

test.each([
  ["17 % 5", 2],
  ["-7 % 3", 2],
  ["17 % (2 + 3)", 2],
  ["15% * 80", 12],
  ["80 * 15%", 12],
  ["(1250 + 349.99) * 15%", 239.9985],
  ["80 * (1 + 5%)", 84],
  ["100% - 20%", 0.8],
  ["10% + 5%", 0.15],
  ["80 + (5%)", 80.05],
])("reads %% clearly in %s", (expression, expected) => {
  expect(calculate({ expression }).result).toBe(expected);
});

test("rejects an ambiguous added percent with both rewrites", () => {
  const message = errorOf("80 + 5%");
  expect(message).toContain("80 * (1 + 0.05)");
  expect(message).toContain("80 + 0.05");
  errorOf("80 - 5%");
});

test.each([
  ["1 / 0", "Division by zero"],
  ["5 % 0", "Modulo by zero"],
  ["tan(pi / 2)", "Division by zero"],
  ["sqrt(-1)", "no real-number result"],
  ["ln(0)", "infinite or too large"],
  ["10 ^ 400", "infinite or too large"],
  ["1e999", "infinite or too large"],
  ["2 +", "ended early"],
  ["", "ended early"],
  ["* 2", 'Expected a number before "*"'],
  ["(1 + 2", 'Missing closing ")"'],
  ["1 + 2)", "without a matching"],
  ["2 (3)", "Expected an operator"],
  ["2 pi", "Expected an operator"],
  ["1,234 * 2", "without thousands separators"],
  ["round(1,234.5)", "without thousands separators"],
  ["$5 * 2", 'Unexpected character "$"'],
  ["15% of 80", "15% * 80"],
  ["log(10)", "log10"],
  ["sqrt 4", "sqrt(2)"],
  ["sqrt()", "takes 1 argument"],
  ["constructor(1)", 'Unknown name "constructor"'],
])("explains the problem in %p", (expression, expected) => {
  expect(errorOf(expression)).toContain(expected);
});

test("bounds expression length and nesting", () => {
  expect(errorOf("1+".repeat(300) + "1")).toContain("too long");
  expect(errorOf("(".repeat(100) + "1" + ")".repeat(100))).toContain("too deeply");
  expect(errorOf("-".repeat(100) + "1")).toContain("too deeply");
  expect(errorOf("2^".repeat(100) + "1")).toContain("too deeply");
  expect(calculate({ expression: "1+".repeat(200) + "1" }).result).toBe(201);
});

test("marks results beyond exact integer precision as approximate", () => {
  expect(calculate({ expression: "2^64" }).note).toContain("Approximate");
});

test("tool runs its own example", async () => {
  await expect(
    calculateTool.run(calculateTool.schema.parse(calculateTool.exampleArgs)),
  ).resolves.toMatchObject({ result: 239.9985 });
});
