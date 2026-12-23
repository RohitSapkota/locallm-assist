import { z } from "zod";

import { ToolError, type ToolContext, type ToolDefinition } from "../base";
import { excerptErrorBody, readBody, withTimeout } from "../fetch-page/service";

const RATES_URL = "https://api.frankfurter.dev/v1/latest";
const REQUEST_TIMEOUT_MS = 8_000;

const ratesSchema = z.object({
  date: z.string(),
  rates: z.record(z.string(), z.number()),
});

type ConvertCurrencyInput = { amount: number; from: string; to: string };
type ConvertCurrencyResult = ConvertCurrencyInput & {
  result: number;
  rate: number;
  rateDate: string;
  source: string;
};

export async function convertCurrency(
  { amount, from, to }: ConvertCurrencyInput,
  context: ToolContext,
): Promise<ConvertCurrencyResult> {
  const source = "European Central Bank reference rates via frankfurter.dev";
  if (from === to) {
    throw new ToolError("validation_error", "from and to are the same currency");
  }

  const url = new URL(RATES_URL);
  url.searchParams.set("base", from);
  url.searchParams.set("symbols", to);

  return withTimeout("Exchange rate request", REQUEST_TIMEOUT_MS, async (signal) => {
    const res = await context.fetch(url, {
      headers: { Accept: "application/json" },
      signal,
    });
    const { text } = await readBody(res);
    if (res.status === 404 || res.status === 422) {
      throw new ToolError(
        "validation_error",
        `No rate for ${from} to ${to}. Only about 30 major currencies are covered; try search_web for others.`,
      );
    }
    if (!res.ok) {
      throw new ToolError(
        "external_service_error",
        `Exchange rate request failed: ${res.status} ${await excerptErrorBody(text)}`,
      );
    }

    const parsed = ratesSchema.safeParse(JSON.parse(text));
    const rate = parsed.data?.rates[to];
    if (!parsed.success || rate === undefined) {
      throw new ToolError(
        "external_service_error",
        "Exchange rate provider returned an unexpected response",
      );
    }

    return {
      amount,
      from,
      to,
      result: Number((amount * rate).toFixed(2)),
      rate,
      rateDate: parsed.data.date,
      source,
    };
  });
}

const currencyCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/, "Use a 3-letter currency code such as USD, EUR or AUD");

export const convertCurrencyTool = {
  name: "convert_currency",
  description:
    "Convert money between major currencies at the latest daily reference rate. Uses 3-letter codes.",
  whenToUse: "Use when the user asks for an exchange rate or an amount in another currency.",
  exampleArgs: { amount: 100, from: "USD", to: "AUD" },
  hint: /\b(exchange rate|currency|USD|EUR|GBP|AUD|JPY|CAD|NZD|INR|NPR|euros?|dollars? (in|to)|yen|rupees?)\b/i,
  schema: z.object({
    amount: z.number().positive(),
    from: currencyCode,
    to: currencyCode,
  }),
  run: async (input, context) => convertCurrency(input, context),
} satisfies ToolDefinition<ConvertCurrencyInput, ConvertCurrencyResult>;
