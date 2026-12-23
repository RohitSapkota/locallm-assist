import { ToolError } from "../base";

export type CalculateInput = {
  expression: string;
};

export type CalculateResult = {
  expression: string;
  result: number;
  note?: string;
};

type Token = { type: "number" | "name" | "symbol" | "end"; text: string };

/** `isPercent` marks a bare postfix percent, so "80 + 5%" can be rejected. */
type Operand = { value: number; isPercent: boolean };

const MAX_EXPRESSION_LENGTH = 500;
const MAX_DEPTH = 50;
const TOKEN_PATTERN =
  /\s*(?:((?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)|([a-z_][a-z0-9_]*)|(\*\*|[-+*/%^(),]))/iy;

const CONSTANTS = new Map([
  ["pi", Math.PI],
  ["e", Math.E],
]);

type MathFunction = {
  minArgs: number;
  maxArgs: number;
  run: (...args: number[]) => number;
};

const FUNCTIONS = new Map<string, MathFunction>([
  ["sqrt", unary(Math.sqrt)],
  ["abs", unary(Math.abs)],
  ["round", { minArgs: 1, maxArgs: 2, run: round }],
  ["floor", unary((value) => Math.floor(cleanNumber(value)))],
  ["ceil", unary((value) => Math.ceil(cleanNumber(value)))],
  ["min", { minArgs: 1, maxArgs: Infinity, run: Math.min }],
  ["max", { minArgs: 1, maxArgs: Infinity, run: Math.max }],
  ["ln", unary(Math.log)],
  ["log10", unary(Math.log10)],
  ["sin", unary(sin)],
  ["cos", unary(cos)],
  ["tan", unary((value) => divide(sin(value), cos(value)))],
]);

function unary(run: (value: number) => number): MathFunction {
  return { minArgs: 1, maxArgs: 1, run };
}

function fail(message: string): never {
  throw new ToolError("validation_error", message);
}

/** Drops binary float noise, for example 0.30000000000000004 becomes 0.3. */
function cleanNumber(value: number) {
  return Number.isInteger(value) ? value : Number(value.toPrecision(15));
}

function round(value: number, digits = 0) {
  if (!Number.isInteger(digits) || digits < 0 || digits > 15) {
    fail(
      "The second argument of round is the number of decimal places, a whole number from 0 to 15. Write numbers without thousands separators.",
    );
  }

  if (Math.abs(value) >= 1e15) {
    return value;
  }

  const scale = 10 ** digits;
  const rounded = Math.round(cleanNumber(Math.abs(value) * scale)) / scale;
  return value < 0 ? -rounded : rounded;
}

/** Makes sin(pi) and cos(pi / 2) exactly 0 instead of about 1e-16. */
function sin(value: number) {
  const result = Math.sin(value);
  return Math.abs(value) > 1 && Math.abs(result) < 1e-15 ? 0 : result;
}

function cos(value: number) {
  const result = Math.cos(value);
  return Math.abs(result) < 1e-15 ? 0 : result;
}

/** Snaps differences that are only float noise, such as 0.1 + 0.2 - 0.3, to 0. */
function add(left: number, right: number) {
  const sum = left + right;
  if (Number.isInteger(left) && Number.isInteger(right)) {
    return sum;
  }

  const noise = 2 * Number.EPSILON * Math.max(Math.abs(left), Math.abs(right));
  return Math.abs(sum) <= noise ? 0 : sum;
}

function divide(left: number, right: number) {
  if (right === 0) {
    fail("Division by zero. Change the expression so the divisor is not 0.");
  }

  return left / right;
}

/** Floored modulo: the result takes the sign of the divisor. */
function modulo(left: number, right: number) {
  if (right === 0) {
    fail("Modulo by zero. Change the expression so the divisor is not 0.");
  }

  if (Number.isInteger(left) && Number.isInteger(right)) {
    const remainder = left % right;
    return remainder !== 0 && remainder < 0 !== right < 0
      ? remainder + right
      : remainder;
  }

  return add(left, -right * Math.floor(cleanNumber(left / right)));
}

function requireFinite(value: number, operation: string) {
  if (Number.isNaN(value)) {
    fail(`${operation} has no real-number result for the given value.`);
  }

  if (!Number.isFinite(value)) {
    fail(`${operation} is infinite or too large to calculate.`);
  }

  return value;
}

function tokenize(expression: string) {
  const source = expression
    .replace(/×/g, "*")
    .replace(/÷/g, "/")
    .replace(/−/g, "-")
    .trimEnd();
  const tokens: Token[] = [];
  TOKEN_PATTERN.lastIndex = 0;

  while (TOKEN_PATTERN.lastIndex < source.length) {
    const position = TOKEN_PATTERN.lastIndex;
    const match = TOKEN_PATTERN.exec(source);
    if (!match) {
      const character = source.slice(position).trimStart().charAt(0);
      fail(
        `Unexpected character "${character}". Use only numbers, + - * / % ^, parentheses and supported functions, without units or currency signs.`,
      );
    }

    const [, number, name, symbol] = match;
    if (number !== undefined) {
      tokens.push({ type: "number", text: number });
    } else if (name !== undefined) {
      tokens.push({ type: "name", text: name.toLowerCase() });
    } else {
      tokens.push({ type: "symbol", text: symbol === "**" ? "^" : symbol! });
    }
  }

  return tokens;
}

/** Recursive-descent parser that evaluates as it parses. */
class Evaluator {
  private position = 0;
  private depth = 0;

  constructor(private readonly tokens: Token[]) {}

  evaluate() {
    const value = this.sum();
    const next = this.peek();

    if (next.type === "end") {
      return value;
    }
    if (next.text === ",") {
      fail(
        'Unexpected ",". Write numbers without thousands separators, for example 1234 instead of 1,234.',
      );
    }
    if (next.text === ")") {
      fail('Unexpected ")" without a matching "(".');
    }
    return fail(
      `Expected an operator before "${next.text}". Write multiplication with *, for example 2 * 3.`,
    );
  }

  private peek(): Token {
    return this.tokens[this.position] ?? { type: "end", text: "" };
  }

  private takeSymbol(...symbols: string[]) {
    const token = this.peek();
    if (token.type !== "symbol" || !symbols.includes(token.text)) {
      return undefined;
    }

    this.position += 1;
    return token.text;
  }

  private sum() {
    let { value, isPercent } = this.product();

    for (;;) {
      const operator = this.takeSymbol("+", "-");
      if (!operator) {
        return requireFinite(value, "The sum");
      }

      const right = this.product();
      // "80 + 5%" can mean 84 or 80.05. Both readings agree only when left is 1.
      if (right.isPercent && !isPercent && value !== 1) {
        const [left, fraction] = [cleanNumber(value), cleanNumber(right.value)];
        fail(
          `Adding or subtracting a percent is ambiguous. To change ${left} by that percent write ${left} * (1 ${operator} ${fraction}); to use the plain fraction write ${left} ${operator} ${fraction}.`,
        );
      }

      value = add(value, operator === "+" ? right.value : -right.value);
      isPercent &&= right.isPercent;
    }
  }

  private product(): Operand {
    let left = this.signed();

    for (;;) {
      const operator = this.takeSymbol("*", "/", "%");
      if (!operator) {
        return left;
      }

      const right = this.signed().value;
      const value =
        operator === "*"
          ? left.value * right
          : operator === "/"
            ? divide(left.value, right)
            : modulo(left.value, right);
      left = { value: requireFinite(value, `The "${operator}" result`), isPercent: false };
    }
  }

  private signed(): Operand {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) {
      fail(
        `Expression is nested too deeply (limit ${MAX_DEPTH}). Split it into smaller calculations.`,
      );
    }

    const sign = this.takeSymbol("+", "-");
    const operand = sign ? this.signed() : this.power();
    this.depth -= 1;
    return sign === "-" ? { ...operand, value: -operand.value } : operand;
  }

  private power(): Operand {
    const base = this.percent();
    if (!this.takeSymbol("^")) {
      return base;
    }

    // Right-associative, and the exponent may carry its own sign: 2^-1.
    const value = base.value ** this.signed().value;
    return { value: requireFinite(value, "The power"), isPercent: false };
  }

  private percent(): Operand {
    const value = this.primary();
    const after = this.tokens[this.position + 1];
    const isModulo =
      after?.type === "number" || after?.type === "name" || after?.text === "(";

    if (isModulo || !this.takeSymbol("%")) {
      return { value, isPercent: false };
    }

    return { value: value / 100, isPercent: true };
  }

  private primary(): number {
    const token = this.peek();
    this.position += 1;

    if (token.type === "number") {
      return requireFinite(Number(token.text), `The number ${token.text}`);
    }
    if (token.type === "name") {
      return this.named(token.text);
    }
    if (token.text === "(") {
      const value = this.sum();
      this.closeParenthesis();
      return value;
    }
    if (token.type === "end") {
      return fail("Expression ended early. Add the missing number.");
    }
    return fail(`Expected a number before "${token.text}".`);
  }

  private named(name: string): number {
    const constant = CONSTANTS.get(name);
    if (constant !== undefined) {
      return constant;
    }

    const definition = FUNCTIONS.get(name);
    if (!definition) {
      const hint =
        name === "of"
          ? 'Write "15% of 80" as 15% * 80. '
          : name === "log"
            ? "Use ln for the natural log or log10 for base 10. "
            : "";
      return fail(
        `Unknown name "${name}". ${hint}Supported: ${[...FUNCTIONS.keys(), ...CONSTANTS.keys()].join(", ")}.`,
      );
    }

    if (!this.takeSymbol("(")) {
      fail(`Write ${name} with parentheses, for example ${name}(2).`);
    }

    const args: number[] = [];
    if (this.peek().text !== ")") {
      do {
        args.push(this.sum());
      } while (this.takeSymbol(","));
    }
    this.closeParenthesis();

    if (args.length < definition.minArgs || args.length > definition.maxArgs) {
      const expected =
        definition.maxArgs === Infinity
          ? "at least 1 argument"
          : definition.maxArgs === 1
            ? "1 argument"
            : `${definition.minArgs} or ${definition.maxArgs} arguments`;
      fail(
        `${name} takes ${expected}, got ${args.length}. Write numbers without thousands separators.`,
      );
    }

    return requireFinite(definition.run(...args), name);
  }

  private closeParenthesis() {
    if (!this.takeSymbol(")")) {
      const next = this.peek();
      fail(
        next.type === "end"
          ? 'Missing closing ")".'
          : `Expected an operator or ")" before "${next.text}".`,
      );
    }
  }
}

export function calculate({ expression }: CalculateInput): CalculateResult {
  if (expression.length > MAX_EXPRESSION_LENGTH) {
    fail(
      `Expression is too long (limit ${MAX_EXPRESSION_LENGTH} characters). Split it into smaller calculations.`,
    );
  }

  // Adding 0 turns -0 into 0.
  const result = cleanNumber(new Evaluator(tokenize(expression)).evaluate()) + 0;

  return {
    expression,
    result,
    ...(Math.abs(result) > Number.MAX_SAFE_INTEGER && {
      note: "Approximate: only about the first 15 digits are exact.",
    }),
  };
}
