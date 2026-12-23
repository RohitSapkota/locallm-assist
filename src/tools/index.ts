import type { ToolContext } from "./base";
import { calculateTool } from "./calculator/tool";
import { convertCurrencyTool } from "./currency/tool";
import { calculateDateTool } from "./dates/tool";
import { getDateTimeTool } from "./datetime/tool";
import { fetchPageTool } from "./fetch-page/tool";
import {
  editFileTool,
  listFilesTool,
  readFileTool,
  searchFilesTool,
  writeFileTool,
} from "./files/tool";
import { createToolRegistry, type ToolCall } from "./registry";
import { analyzeTextTool } from "./text/tool";
import { convertUnitsTool } from "./units/tool";
import { getWeatherTool } from "./weather/tool";
import { searchWebTool } from "./web-search/tool";
import { lookupWikipediaTool } from "./wikipedia/tool";

const standardTools = [
  calculateTool,
  convertUnitsTool,
  convertCurrencyTool,
  getDateTimeTool,
  calculateDateTool,
  analyzeTextTool,
  getWeatherTool,
  lookupWikipediaTool,
  searchWebTool,
  fetchPageTool,
];
const fileTools = [listFilesTool, readFileTool, searchFilesTool];

const standardRegistry = createToolRegistry(standardTools);
const readRegistry = createToolRegistry([...standardTools, ...fileTools]);
const writeRegistry = createToolRegistry([
  ...standardTools,
  ...fileTools,
  writeFileTool,
  editFileTool,
]);

/** Tools that change files, after which earlier reads may be out of date. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  writeFileTool.name,
  editFileTool.name,
]);

export type FileAccess = Pick<ToolContext, "filesRoot" | "allowWrite">;

/** File tools are offered only when the user has granted a directory. */
export function getToolRegistry({ filesRoot, allowWrite }: FileAccess = {}) {
  if (!filesRoot) {
    return standardRegistry;
  }
  return allowWrite ? writeRegistry : readRegistry;
}

export function executeToolCall(call: ToolCall, context: ToolContext) {
  return getToolRegistry(context).execute(call, context);
}
