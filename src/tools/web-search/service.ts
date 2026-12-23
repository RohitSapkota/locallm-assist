import { ToolError, type ToolContext } from "../base";
import {
  decodeEntities,
  excerptErrorBody,
  readBody,
  withTimeout,
} from "../fetch-page/service";

export type WebSearchInput = {
  query: string;
  limit?: number;
};

export type WebSearchResultItem = {
  title: string;
  url: string;
  snippet: string | null;
};

export type WebSearchResult = {
  provider: "duckduckgo";
  query: string;
  results: WebSearchResultItem[];
};

type FetchWebSearchOptions = {
  timeoutMs?: number;
};

type SearchResultAccumulator = {
  titleParts: string[];
  url: string;
  snippetParts: string[];
};

const DUCKDUCKGO_HTML_SEARCH_URL = "https://html.duckduckgo.com/html/";
const DUCKDUCKGO_LITE_SEARCH_URL = "https://lite.duckduckgo.com/lite/";
const SEARCH_REQUEST_TIMEOUT_MS = 8_000;
const DEFAULT_RESULT_LIMIT = 5;
const NO_RESULTS_PATTERN =
  /\b(no results|did not match any documents|no more results)\b/i;
const BOT_CHALLENGE_PATTERN =
  /anomaly-modal|anomaly\.js|challenge-form|bots use DuckDuckGo too/i;
const SUPPORTED_RESULT_PROTOCOLS = new Set(["http:", "https:"]);

function collapseWhitespace(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

class BotChallengeError extends ToolError {
  constructor() {
    super(
      "external_service_error",
      "Web search is blocked: DuckDuckGo is asking for a human verification. Do not retry the search now; answer from what you know and say that it could not be verified online.",
    );
  }
}

function isAdUrl(url: URL) {
  return /(^|\.)duckduckgo\.com$/.test(url.hostname) && url.pathname === "/y.js";
}

function resolveResultUrl(rawHref: string | null) {
  if (!rawHref) {
    return null;
  }

  const trimmedHref = decodeEntities(rawHref).trim();
  if (!trimmedHref) {
    return null;
  }

  let parsedHref: URL;
  try {
    parsedHref = new URL(
      trimmedHref.startsWith("//") ? `https:${trimmedHref}` : trimmedHref,
      DUCKDUCKGO_HTML_SEARCH_URL,
    );
  } catch {
    return null;
  }

  if (isAdUrl(parsedHref)) {
    return null;
  }

  const redirectTarget = parsedHref.searchParams.get("uddg");
  if (redirectTarget) {
    try {
      const parsedTarget = new URL(redirectTarget);
      if (SUPPORTED_RESULT_PROTOCOLS.has(parsedTarget.protocol)) {
        return isAdUrl(parsedTarget) ? null : parsedTarget.toString();
      }
    } catch {
      return null;
    }
  }

  if (!SUPPORTED_RESULT_PROTOCOLS.has(parsedHref.protocol)) {
    return null;
  }

  return parsedHref.toString();
}

async function fetchSearchPageHtml(
  endpoint: string,
  query: string,
  context: ToolContext,
  timeoutMs: number,
) {
  const searchUrl = new URL(endpoint);
  searchUrl.searchParams.set("q", query);

  return withTimeout("Web search request", timeoutMs, async (signal) => {
    const res = await context.fetch(searchUrl, {
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
        "User-Agent": "locallm-assist/1.0",
      },
      signal,
    });
    const { text: html } = await readBody(res);

    if (!res.ok) {
      if (BOT_CHALLENGE_PATTERN.test(html)) {
        throw new BotChallengeError();
      }

      throw new ToolError(
        "external_service_error",
        `Web search request failed: ${res.status} ${await excerptErrorBody(html)}`.trim(),
      );
    }

    return html;
  });
}

async function extractSearchResults(
  html: string,
  limit: number,
): Promise<WebSearchResultItem[]> {
  const seenUrls = new Set<string>();
  const pendingResults: SearchResultAccumulator[] = [];
  // Null while inside a skipped result, so its snippet is dropped as well.
  let activeResult: SearchResultAccumulator | null = null;

  const startResult = (rawHref: string | null) => {
    const url = resolveResultUrl(rawHref);
    if (!url || seenUrls.has(url)) {
      activeResult = null;
      return;
    }

    const result: SearchResultAccumulator = {
      titleParts: [],
      url,
      snippetParts: [],
    };

    seenUrls.add(url);
    pendingResults.push(result);
    activeResult = result;
  };

  // The html endpoint uses result__* classes, the lite endpoint result-*.
  await new HTMLRewriter()
    .on("a.result__a, a.result-link", {
      element(element) {
        startResult(element.getAttribute("href"));
      },
      text(text) {
        activeResult?.titleParts.push(text.text);
      },
    })
    .on(".result__snippet, td.result-snippet", {
      text(text) {
        activeResult?.snippetParts.push(text.text);
      },
    })
    .transform(new Response(html))
    .text();

  const results = pendingResults
    .map<WebSearchResultItem | null>((result) => {
      const title = collapseWhitespace(
        decodeEntities(result.titleParts.join("")),
      );
      if (!title) {
        return null;
      }

      const snippet = collapseWhitespace(
        decodeEntities(result.snippetParts.join("")),
      );

      return {
        title,
        url: result.url,
        snippet: snippet || null,
      };
    })
    .filter((result): result is WebSearchResultItem => result !== null)
    .slice(0, limit);

  if (results.length === 0 && BOT_CHALLENGE_PATTERN.test(html)) {
    throw new BotChallengeError();
  }

  if (results.length === 0 && !NO_RESULTS_PATTERN.test(html)) {
    throw new ToolError(
      "external_service_error",
      "Search provider returned an unreadable results page",
    );
  }

  return results;
}

export async function fetchWebSearchResults(
  input: WebSearchInput,
  context: ToolContext,
  options: FetchWebSearchOptions = {},
): Promise<WebSearchResult> {
  const timeoutMs = options.timeoutMs ?? SEARCH_REQUEST_TIMEOUT_MS;
  const limit = input.limit ?? DEFAULT_RESULT_LIMIT;
  const searchEndpoint = async (endpoint: string) =>
    extractSearchResults(
      await fetchSearchPageHtml(endpoint, input.query, context, timeoutMs),
      limit,
    );

  let results: WebSearchResultItem[];
  try {
    results = await searchEndpoint(DUCKDUCKGO_HTML_SEARCH_URL);
  } catch (error) {
    // A bot challenge is the provider saying no, not an outage to route around.
    if (error instanceof BotChallengeError) {
      throw error;
    }

    results = await searchEndpoint(DUCKDUCKGO_LITE_SEARCH_URL);
  }

  return {
    provider: "duckduckgo",
    query: input.query,
    results,
  };
}
