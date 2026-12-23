import { z } from "zod";

import { ToolError, type ToolDefinition } from "../base";

type Dimension =
  | "length" | "mass" | "volume" | "area" | "speed" | "time" | "data" | "energy"
  | "power" | "pressure" | "temperature";

/** Factor to the base unit of the dimension. Volumes and cups are US measures. */
const UNITS: [Dimension, number, string][] = [
  ["length", 0.001, "mm millimeter millimetre"],
  ["length", 0.01, "cm centimeter centimetre"],
  ["length", 1, "m meter metre"],
  ["length", 1000, "km kilometer kilometre"],
  ["length", 0.0254, "in inch inches"],
  ["length", 0.3048, "ft foot feet"],
  ["length", 0.9144, "yd yard"],
  ["length", 1609.344, "mi mile"],
  ["length", 1852, "nmi nauticalmile"],
  ["mass", 1e-6, "mg milligram"],
  ["mass", 0.001, "g gram"],
  ["mass", 1, "kg kilogram kilo"],
  ["mass", 1000, "t tonne metricton"],
  ["mass", 0.028349523125, "oz ounce"],
  ["mass", 0.45359237, "lb pound"],
  ["mass", 6.35029318, "st stone"],
  ["mass", 907.18474, "ton uston shortton"],
  ["volume", 0.001, "ml milliliter millilitre"],
  ["volume", 1, "l liter litre"],
  ["volume", 1000, "m3 cubicmeter cubicmetre"],
  ["volume", 0.00492892159375, "tsp teaspoon"],
  ["volume", 0.01478676478125, "tbsp tablespoon"],
  ["volume", 0.0295735295625, "floz fluidounce"],
  ["volume", 0.2365882365, "cup"],
  ["volume", 0.473176473, "pt pint"],
  ["volume", 0.946352946, "qt quart"],
  ["volume", 3.785411784, "gal gallon"],
  ["volume", 4.54609, "ukgal ukgallon imperialgallon"],
  ["volume", 0.56826125, "ukpt ukpint imperialpint"],
  ["area", 1, "m2 sqm squaremeter squaremetre"],
  ["area", 1e6, "km2 sqkm squarekilometer squarekilometre"],
  ["area", 0.09290304, "ft2 sqft squarefoot squarefeet"],
  ["area", 4046.8564224, "acre"],
  ["area", 10_000, "ha hectare"],
  ["area", 2589988.110336, "mi2 sqmi squaremile"],
  ["speed", 1, "m/s mps"],
  ["speed", 1 / 3.6, "km/h kmh kph"],
  ["speed", 0.44704, "mph mi/h"],
  ["speed", 1852 / 3600, "kn knot"],
  ["time", 0.001, "ms millisecond"],
  ["time", 1, "s sec second"],
  ["time", 60, "min minute"],
  ["time", 3600, "h hr hour"],
  ["time", 86400, "d day"],
  ["time", 604800, "wk week"],
  ["data", 1, "b byte"],
  ["data", 1e3, "kb kilobyte"],
  ["data", 1e6, "mb megabyte"],
  ["data", 1e9, "gb gigabyte"],
  ["data", 1e12, "tb terabyte"],
  ["data", 1024, "kib kibibyte"],
  ["data", 1024 ** 2, "mib mebibyte"],
  ["data", 1024 ** 3, "gib gibibyte"],
  ["data", 1024 ** 4, "tib tebibyte"],
  ["energy", 1, "j joule"],
  ["energy", 1000, "kj kilojoule"],
  ["energy", 4184, "kcal calorie kilocalorie"],
  ["energy", 3_600_000, "kwh kilowatthour"],
  ["power", 1, "w watt"],
  ["power", 1000, "kw kilowatt"],
  ["power", 745.6998715822702, "hp horsepower"],
  ["pressure", 100, "hpa mbar millibar"],
  ["pressure", 1000, "kpa kilopascal"],
  ["pressure", 100_000, "bar"],
  ["pressure", 6894.757293168361, "psi"],
  ["pressure", 101_325, "atm atmosphere"],
  ["temperature", 1, "c celsius"],
  ["temperature", 1, "f fahrenheit"],
  ["temperature", 1, "k kelvin"],
];

const UNIT_BY_NAME = new Map(
  UNITS.flatMap(([dimension, factor, names]) => {
    const [symbol = "", ...aliases] = names.split(" ");
    return [symbol, ...aliases].map(
      (name) => [name, { dimension, factor, symbol }] as const,
    );
  }),
);

function findUnit(raw: string) {
  const name = raw
    .toLowerCase()
    .replace(/²/g, "2")
    .replace(/³/g, "3")
    .replace(/[\s°._-]|degrees?/g, "");
  const unit = UNIT_BY_NAME.get(name) ?? UNIT_BY_NAME.get(name.replace(/s$/, ""));
  if (!unit) {
    throw new ToolError(
      "validation_error",
      `Unknown unit: ${raw.slice(0, 40)}. Use a common unit such as km, mi, kg, lb, l, gal, c, f, km/h. For money use convert_currency.`,
    );
  }
  return unit;
}

function convertTemperature(value: number, from: string, to: string) {
  const celsius =
    from === "f" ? ((value - 32) * 5) / 9 : from === "k" ? value - 273.15 : value;
  if (celsius < -273.15) {
    throw new ToolError("validation_error", "Temperature is below absolute zero");
  }
  return to === "f" ? (celsius * 9) / 5 + 32 : to === "k" ? celsius + 273.15 : celsius;
}

type ConvertUnitsInput = { value: number; from: string; to: string };

export function convertUnits({ value, from, to }: ConvertUnitsInput) {
  const source = findUnit(from);
  const target = findUnit(to);
  if (source.dimension !== target.dimension) {
    throw new ToolError(
      "validation_error",
      `Cannot convert ${source.dimension} (${from}) to ${target.dimension} (${to})`,
    );
  }

  const result =
    source.dimension === "temperature"
      ? convertTemperature(value, source.symbol, target.symbol)
      : (value * source.factor) / target.factor;
  return {
    value,
    from: source.symbol,
    to: target.symbol,
    result: Number(result.toPrecision(10)),
  };
}

export const convertUnitsTool = {
  name: "convert_units",
  description:
    "Convert between units of length, weight, volume (US cups and gallons), area, speed, time, data, energy, power, pressure or temperature.",
  whenToUse: "Use when a measurement must be given in another unit. Not for money.",
  exampleArgs: { value: 10, from: "mi", to: "km" },
  hint: /\bconvert\b|\bhow many (km|kilomet|miles|met(er|re)s|feet|inches|cm|kg|kilos|pounds|lbs|grams|ounces|oz|lit(er|re)s|ml|cups|gallons|minutes|seconds|hours)|\d\s*(km|mi|miles?|kg|lbs?|pounds|feet|ft|inch(es)?|cm|gallons?|lit(er|re)s?|cups?|oz|ounces|°?[cf]|celsius|fahrenheit)\b.*\b(in|to|into)\b/i,
  schema: z.object({
    value: z.number(),
    from: z.string().trim().min(1),
    to: z.string().trim().min(1),
  }),
  run: async (input) => convertUnits(input),
} satisfies ToolDefinition<ConvertUnitsInput, ReturnType<typeof convertUnits>>;
