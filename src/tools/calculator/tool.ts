import { z } from "zod";

import type { ToolDefinition } from "../base";
import {
  calculate,
  type CalculateInput,
  type CalculateResult,
} from "./service";

const calculateSchema = z.object({
  expression: z.string().trim().min(1),
});

export const calculateTool = {
  name: "calculate",
  description:
    "Calculate a math expression exactly as written. Supports + - * / ^, parentheses, pi, e, sqrt, abs, round(x, places), floor, ceil, min, max, ln, log10, and sin, cos, tan in radians. A percent works like 15% * 80; to add 5% write 80 * 1.05. With a number right after it, % is modulo, like 17 % 5.",
  whenToUse:
    "Use when the answer needs any arithmetic, including sums, percentages, averages, or unit conversions. Do not work it out yourself.",
  exampleArgs: {
    expression: "(1250 + 349.99) * 15%",
  },
  hint: /\d\s*[-+*\/x×÷^]\s*\(?\d|\d\s*%|\b(percent|average|sum of|total|multipl|divided|square root|tip|discount|interest|calculate)/i,
  schema: calculateSchema,
  run: async (input) => calculate(input),
} satisfies ToolDefinition<CalculateInput, CalculateResult>;
