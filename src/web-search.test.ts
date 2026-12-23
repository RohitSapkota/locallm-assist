import { expect, test } from "bun:test";

import { createToolContext } from "./tools/base";
import { fetchWebSearchResults } from "./tools/web-search/service";

test("fetches and parses web search results", async () => {
  const calls: string[] = [];
  const fetchMock = (async (input, init) => {
    expect(init?.signal).toBeDefined();
    const url = typeof input === "string" ? input : input.toString();
    calls.push(url);

    return new Response(`
      <html>
        <body>
          <div class="result">
            <h2 class="result__title">
              <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fposts%2Flocal-llm">
                Local <b>LLM</b> roundup
              </a>
            </h2>
            <div class="result__snippet">Latest coverage of open-weight model releases.</div>
          </div>
          <table>
            <tr>
              <td>
                <a class="result-link" href="https://example.org/news/agents">Agent search news</a>
              </td>
            </tr>
            <tr>
              <td class="result-snippet">Product updates for search-enabled agents.</td>
            </tr>
            <tr>
              <td>
                <a class="result-link" href="https://example.net/blog/tooling">Third result</a>
              </td>
            </tr>
            <tr>
              <td class="result-snippet">This entry should be trimmed by the limit.</td>
            </tr>
          </table>
        </body>
      </html>
    `);
  }) as typeof fetch;

  await expect(
    fetchWebSearchResults(
      { query: "local llm", limit: 2 },
      createToolContext({ fetch: fetchMock }),
    ),
  ).resolves.toEqual({
    provider: "duckduckgo",
    query: "local llm",
    results: [
      {
        title: "Local LLM roundup",
        url: "https://example.com/posts/local-llm",
        snippet: "Latest coverage of open-weight model releases.",
      },
      {
        title: "Agent search news",
        url: "https://example.org/news/agents",
        snippet: "Product updates for search-enabled agents.",
      },
    ],
  });

  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("https://html.duckduckgo.com/html/");
  expect(calls[0]).toContain("q=local+llm");
});

test("returns an empty result set when the provider reports no matches", async () => {
  const fetchMock = (async () =>
    new Response(`
      <html>
        <body>
          <p>No results found for local llm</p>
        </body>
      </html>
    `)) as unknown as typeof fetch;

  await expect(
    fetchWebSearchResults(
      { query: "local llm" },
      createToolContext({ fetch: fetchMock }),
    ),
  ).resolves.toEqual({
    provider: "duckduckgo",
    query: "local llm",
    results: [],
  });
});

test("surfaces a provider-shape error when no results can be parsed", async () => {
  const fetchMock = (async () =>
    new Response(`
      <html>
        <body>
          <h1>Verification required</h1>
        </body>
      </html>
    `)) as unknown as typeof fetch;

  await expect(
    fetchWebSearchResults(
      { query: "local llm" },
      createToolContext({ fetch: fetchMock }),
    ),
  ).rejects.toThrow("Search provider returned an unreadable results page");
});

const challengePage = `
  <form id="challenge-form" action="//duckduckgo.com/anomaly.js?sv=html" method="POST">
    <div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div>
  </form>
`;

function searchWith(
  respond: (url: URL) => Response | Promise<Response>,
  options?: { timeoutMs?: number },
) {
  const hosts: string[] = [];
  const fetchMock = (async (input) => {
    const url = new URL(String(input));
    hosts.push(url.hostname);
    return respond(url);
  }) as typeof fetch;

  return {
    hosts,
    result: fetchWebSearchResults(
      { query: "local llm" },
      createToolContext({ fetch: fetchMock }),
      options,
    ),
  };
}

test("skips ads together with their snippets and decodes entities", async () => {
  const { result } = searchWith(
    () =>
      new Response(`
        <a class="result__a" href="https://example.com/?a=1&amp;b=2">Q&amp;A</a>
        <a class="result__snippet">It&#x27;s real</a>
        <a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=shop.test&amp;u3=x">Buy</a>
        <a class="result__snippet">Ad copy</a>
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fduckduckgo.com%2Fy.js%3Fad_domain%3Dx">Buy</a>
        <a class="result__snippet">More ad copy</a>
      `),
  );

  expect((await result).results).toEqual([
    { title: "Q&A", url: "https://example.com/?a=1&b=2", snippet: "It's real" },
  ]);
});

test("falls back to the lite endpoint and parses its markup", async () => {
  const { hosts, result } = searchWith((url) =>
    url.hostname.startsWith("html.")
      ? new Response("down", { status: 503 })
      : new Response(`
          <table>
            <tr>
              <td valign="top">1.&nbsp;</td>
              <td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=1" class='result-link'>First</a></td>
            </tr>
            <tr>
              <td>&nbsp;</td>
              <td class='result-snippet'>About <b>local</b> models.</td>
            </tr>
          </table>
        `),
  );

  expect((await result).results).toEqual([
    {
      title: "First",
      url: "https://example.com/a",
      snippet: "About local models.",
    },
  ]);
  expect(hosts).toEqual(["html.duckduckgo.com", "lite.duckduckgo.com"]);
});

test.each([202, 403])(
  "reports a bot challenge (status %d) without trying another endpoint",
  async (status) => {
    const { hosts, result } = searchWith(
      () => new Response(challengePage, { status }),
    );

    await expect(result).rejects.toMatchObject({
      code: "external_service_error",
      message: expect.stringContaining("human verification"),
    });
    expect(hosts).toHaveLength(1);
  },
);

test("keeps provider error bodies short and free of markup", async () => {
  const { result } = searchWith(
    () => new Response(`<div>${"oops ".repeat(5_000)}</div>`, { status: 500 }),
  );
  const error = await result.catch((caught) => caught);

  expect(error.message).toStartWith("Web search request failed: 500 oops");
  expect(error.message).not.toContain("<");
  expect(error.message.length).toBeLessThan(250);
});

test("times out when the results body stalls", async () => {
  const { result } = searchWith(
    () => new Response(new ReadableStream({ start() {} })),
    { timeoutMs: 20 },
  );

  await expect(result).rejects.toThrow(
    "Web search request timed out after 20ms",
  );
});
