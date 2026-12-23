import type { ToolContext } from "./base";
import { calculateTool } from "./calculator/tool";
import { getDateTimeTool } from "./datetime/tool";
import { fetchPageTool } from "./fetch-page/tool";
import { listFilesTool, readFileTool, searchFilesTool } from "./files/tool";
import { createToolRegistry, type ToolCall } from "./registry";
import { getWeatherTool } from "./weather/tool";
import { searchWebTool } from "./web-search/tool";

const standardTools = [
  getDateTimeTool,
  calculateTool,
  getWeatherTool,
  searchWebTool,
  fetchPageTool,
];

const standardRegistry = createToolRegistry(standardTools);
const registryWithFiles = createToolRegistry([
  ...standardTools,
  listFilesTool,
  readFileTool,
  searchFilesTool,
]);

/** File tools are offered only when the user has granted a directory. */
export function getToolRegistry(filesRoot?: string) {
  return filesRoot ? registryWithFiles : standardRegistry;
}

export function executeToolCall(call: ToolCall, context: ToolContext) {
  return getToolRegistry(context.filesRoot).execute(call, context);
}
