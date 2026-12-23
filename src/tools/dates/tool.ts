import { z } from "zod";

import { ToolError, type ToolDefinition } from "../base";

const DAY_MS = 86_400_000;

type DateMathInput = {
  date?: string;
  until?: string;
  addDays?: number;
  addMonths?: number;
  addYears?: number;
};

type DateMathResult = {
  date: string;
  weekday: string;
  until?: { date: string; weekday: string; days: number; weeksAndDays: string };
};

function parseDate(value: string) {
  const parsed = new Date(`${value}T00:00:00Z`);
  // Date rolls 2025-02-30 over to March, so compare it with what was asked.
  if (Number.isNaN(parsed.getTime()) || formatDate(parsed) !== value) {
    throw new ToolError(
      "validation_error",
      `Invalid date: ${value}. Use a real calendar date as YYYY-MM-DD.`,
    );
  }
  return parsed;
}

function formatDate(date: Date) {
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
}

function getWeekday(date: Date) {
  return new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" }).format(date);
}

/** Moves by whole months, using the last day when the month is too short. */
function addMonths(date: Date, months: number) {
  const target = new Date(date);
  target.setUTCDate(1);
  target.setUTCMonth(target.getUTCMonth() + months);
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return target;
}

export function calculateDate(input: DateMathInput, now = new Date()): DateMathResult {
  const today = new Intl.DateTimeFormat("en-CA", { dateStyle: "short" }).format(now);
  const start = parseDate(input.date ?? today);
  const moved = addMonths(start, (input.addYears ?? 0) * 12 + (input.addMonths ?? 0));
  const date = new Date(moved.getTime() + (input.addDays ?? 0) * DAY_MS);
  const result = { date: formatDate(date), weekday: getWeekday(date) };
  if (input.until === undefined) {
    return result;
  }

  const until = parseDate(input.until);
  const days = Math.round((until.getTime() - date.getTime()) / DAY_MS);
  return {
    ...result,
    until: {
      date: input.until,
      weekday: getWeekday(until),
      days,
      weeksAndDays: `${Math.trunc(days / 7)} weeks and ${days % 7} days`,
    },
  };
}

const offset = z.int().min(-100_000).max(100_000).optional();

export const calculateDateTool = {
  name: "calculate_date",
  description:
    "Work with calendar dates: the weekday of a date, a date plus or minus days, months or years, or the days until another date. date defaults to today. Dates are YYYY-MM-DD.",
  whenToUse:
    "Use when the user asks how long until or since a date, which weekday a date is, or what date something falls on. Do not count days yourself.",
  exampleArgs: { date: "2026-03-01", until: "2026-12-25" },
  hint: /\b(how (long|many (days|weeks|months))|days? (until|till|since|between|from)|what (day|date)|which day|weekday|(days|weeks|months|years) (from|ago|after|before))\b/i,
  schema: z.object({
    date: z.string().trim().optional(),
    until: z.string().trim().optional(),
    addDays: offset,
    addMonths: offset,
    addYears: z.int().min(-1_000).max(1_000).optional(),
  }),
  run: async (input) => calculateDate(input),
} satisfies ToolDefinition<DateMathInput, DateMathResult>;
