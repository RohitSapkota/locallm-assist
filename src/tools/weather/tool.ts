import { z } from "zod";

import type { ToolDefinition } from "../base";
import {
  fetchWeatherByCity,
  type WeatherInput,
  type WeatherResult,
} from "./service";

const weatherSchema = z.object({
  city: z.string().trim().min(2),
  region: z.string().trim().min(2).optional(),
  country: z.string().trim().min(2).optional(),
  days: z.int().min(1).max(7).optional(),
});

export const getWeatherTool = {
  name: "get_weather",
  description:
    "Get current weather for a city, optionally using region or country to disambiguate. Accepts common country codes and selected region abbreviations. Set days (1 to 7) to also get a daily forecast with rain chance. Day 1 is today, so tomorrow needs days 2.",
  whenToUse:
    "Use when the user asks for current weather, or the forecast for today or the next 6 days, for a location.",
  exampleArgs: {
    city: "city name",
    region: "state or region if needed, for example WA",
    country: "country if needed, for example AU",
  },
  hint: /\b(weather|forecast|temperature|rain|snow|umbrella|windy?|humid|hot|cold|jacket)\b/i,
  schema: weatherSchema,
  run: async (input, context) => fetchWeatherByCity(input, context),
} satisfies ToolDefinition<WeatherInput, WeatherResult>;
