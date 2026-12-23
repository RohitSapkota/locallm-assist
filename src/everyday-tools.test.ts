import { expect, test } from "bun:test";

import { getToolRegistry } from "./tools";
import { createToolContext } from "./tools/base";
import { convertCurrencyTool } from "./tools/currency/tool";
import { calculateDate } from "./tools/dates/tool";
import { analyzeText } from "./tools/text/tool";
import { convertUnits } from "./tools/units/tool";
import { lookupWikipedia } from "./tools/wikipedia/tool";

function respondWith(body: unknown, status = 200) {
  const urls: URL[] = [];
  const fetchMock = (async (input) => {
    urls.push(new URL(String(input)));
    return Response.json(body, { status });
  }) as typeof fetch;
  return { urls, context: createToolContext({ fetch: fetchMock }) };
}

test.each([
  [10, "miles", "km", 16.09344],
  [98.6, "°F", "Celsius", 37],
  [0, "c", "k", 273.15],
  [5, "feet", "inches", 60],
  [2, "cups", "ml", 473.176473],
  [100, "km/h", "mph", 62.13711922],
  [1, "GiB", "MB", 1073.741824],
])("converts %d %s to %s", (value, from, to, result) => {
  expect(convertUnits({ value, from, to }).result).toBeCloseTo(result, 6);
});

test("rejects unknown and mismatched units", () => {
  expect(() => convertUnits({ value: 1, from: "blorp", to: "km" })).toThrow("Unknown unit");
  expect(() => convertUnits({ value: 1, from: "kg", to: "km" })).toThrow("Cannot convert");
  expect(() => convertUnits({ value: -500, from: "c", to: "f" })).toThrow("absolute zero");
});

test("calculates dates, weekdays and differences", () => {
  expect(calculateDate({ date: "2026-12-23", until: "2027-01-01" })).toEqual({
    date: "2026-12-23",
    weekday: "Wednesday",
    until: {
      date: "2027-01-01",
      weekday: "Friday",
      days: 9,
      weeksAndDays: "1 weeks and 2 days",
    },
  });
  expect(calculateDate({ date: "2024-01-31", addMonths: 1 }).date).toBe("2024-02-29");
  expect(calculateDate({ date: "2024-02-29", addYears: 1 }).date).toBe("2025-02-28");
  expect(calculateDate({ date: "2026-03-01", addDays: -1 }).date).toBe("2026-02-28");
  expect(calculateDate({}, new Date(2026, 11, 23, 12)).date).toBe("2026-12-23");
  expect(() => calculateDate({ date: "2026-02-30" })).toThrow("Invalid date");
  expect(() => calculateDate({ date: "tomorrow" })).toThrow("Invalid date");
});

test("counts and reverses text", () => {
  expect(analyzeText({ text: "Strawberry", count: "R" })).toEqual({
    characters: 10,
    charactersWithoutSpaces: 10,
    words: 1,
    lines: 1,
    count: "R",
    occurrences: 3,
    reversed: "yrrebwartS",
  });
  expect(analyzeText({ text: "It's a well-known fact 👍🏽" })).toMatchObject({
    words: 4,
    characters: 24,
  });
});

test("converts currency at the published rate", async () => {
  const { urls, context } = respondWith({
    base: "USD",
    date: "2026-12-22",
    rates: { AUD: 1.5 },
  });
  const args = convertCurrencyTool.schema.parse({ amount: 20, from: "usd", to: "aud" });

  await expect(convertCurrencyTool.run(args, context)).resolves.toMatchObject({
    result: 30,
    rate: 1.5,
    rateDate: "2026-12-22",
  });
  expect(urls[0]?.search).toBe("?base=USD&symbols=AUD");
  expect(convertCurrencyTool.schema.safeParse({ amount: 1, from: "dollars", to: "AUD" }).success).toBe(false);
  await expect(
    convertCurrencyTool.run(args, respondWith({ message: "not found" }, 404).context),
  ).rejects.toThrow("No rate for USD to AUD");
});

test("returns Wikipedia introductions in relevance order", async () => {
  const { urls, context } = respondWith({
    query: {
      pages: [
        { title: "Perth, Scotland", index: 2, extract: "A city.", fullurl: "https://en.wikipedia.org/wiki/Perth,_Scotland" },
        { title: "Perth", index: 1, extract: "x".repeat(9_000) },
      ],
    },
  });
  const { articles } = await lookupWikipedia({ topic: "Perth" }, context);

  expect(articles.map(({ title }) => title)).toEqual(["Perth", "Perth, Scotland"]);
  expect(articles[0]?.summary).toHaveLength(2_500);
  expect(urls[0]?.searchParams.get("gsrsearch")).toBe("Perth");
  await expect(
    lookupWikipedia({ topic: "zzz" }, respondWith({ batchcomplete: true }).context),
  ).rejects.toThrow("No Wikipedia article");
});

test.each([
  ["What is 15% of 80?", "calculate"],
  ["How many km is 26 miles?", "convert_units"],
  ["How much is 50 USD in euros?", "convert_currency"],
  ["What time is it in Tokyo?", "get_datetime"],
  ["How many days until Christmas?", "calculate_date"],
  ["How many r's are in strawberry?", "analyze_text"],
  ["Do I need an umbrella in Perth?", "get_weather"],
  ["Who was Ada Lovelace?", "lookup_wikipedia"],
  ["What's the latest Bun release?", "search_web"],
  ["Summarise https://example.com", "fetch_page"],
  ["What does notes.md say?", "read_file"],
  ["Which file mentions the lease?", "search_files"],
  ["Save this to a file", "write_file"],
  ["Mark call mum as done in todo.md", "edit_file"],
])("suggests a tool for: %s", (request, tool) => {
  const registry = getToolRegistry({ filesRoot: "/tmp", allowWrite: true });
  expect(registry.suggestTools(request)).toContain(tool);
});

test("suggests nothing for plain writing requests", () => {
  for (const request of ["Hello", "Write a poem about the sea", "What is the meaning of love?"]) {
    expect(getToolRegistry().suggestTools(request)).toEqual([]);
  }
});
