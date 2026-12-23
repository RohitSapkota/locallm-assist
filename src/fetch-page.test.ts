import { expect, test } from "bun:test";

import { createToolContext } from "./tools/base";
import { fetchPage } from "./tools/fetch-page/service";
import { fetchPageTool } from "./tools/fetch-page/tool";

const PUBLIC_ADDRESS = "93.184.216.34";

function createFetcher(respond: (url: string) => Response) {
  const calls: string[] = [];
  const fetchMock = (async (input, init) => {
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeDefined();
    calls.push(String(input));
    return respond(String(input));
  }) as typeof fetch;

  return { calls, context: createToolContext({ fetch: fetchMock }) };
}

function fetchBody(
  body: string | Uint8Array<ArrayBuffer> | ReadableStream,
  options: { type?: string; find?: string; maxBytes?: number } = {},
) {
  const { context } = createFetcher(
    () =>
      new Response(body, {
        headers: { "Content-Type": options.type ?? "text/html; charset=utf-8" },
      }),
  );

  return fetchPage({ url: "https://example.com/page", find: options.find }, context, {
    maxBytes: options.maxBytes,
    resolveHost: async () => [{ address: PUBLIC_ADDRESS }],
  });
}

test("extracts readable text and keeps its line structure", async () => {
  const result = await fetchBody(`
    <html><head><title>Q&amp;A &ndash; Caf&eacute;</title><style>p{}</style></head>
    <body>
      <nav><ul><li>Home</li></ul></nav>
      <h1>Main <em>title</em></h1>
      <p>It&#8217;s
         one&nbsp;line &lt;b&gt;.<br>Next</p>
      <ul><li><p>First</p></li><li>Second</ul>
      <script>if (a < b) alert("no")</script><svg><title>icon</title></svg>
      <pre>if x:
    y()</pre>
      <footer>Legal</footer>
    </body></html>
  `);

  expect(result).toEqual({
    url: "https://example.com/page",
    title: "Q&A – Café",
    text: "# Main title\n\nIt’s one line <b>.\nNext\n\n- First\n\n- Second\n\nif x:\n    y()",
    truncated: false,
  });
});

test("prefers substantial main content but not a stub", async () => {
  const story = "Story text. ".repeat(30).trim();
  const full = await fetchBody(
    `<div>Cookie banner</div><main><p>${story}</p></main>`,
  );
  expect(full.text).toBe(story);

  const stub = await fetchBody(
    `<div>Real content</div><article>Teaser</article>`,
  );
  expect(stub.text).toBe("Real content\n\nTeaser");
});

test("still reads a page that is wrapped in a form", async () => {
  const result = await fetchBody("<form><p>Everything is here</p></form>");
  expect(result.text).toBe("Everything is here");
});

test("reads text and JSON, and honours the charset", async () => {
  await expect(
    fetchBody('{"a":1}', { type: "application/json" }),
  ).resolves.toMatchObject({ text: '{"a":1}', title: null });
  await expect(
    fetchBody(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), {
      type: "text/plain; charset=iso-8859-1",
    }),
  ).resolves.toMatchObject({ text: "café" });
});

test("rejects unsupported content types and unreadable pages", async () => {
  await expect(
    fetchBody("%PDF", { type: "application/pdf" }),
  ).rejects.toThrow("Cannot read content type application/pdf");
  await expect(
    fetchBody("<div id=root></div><script>run()</script>"),
  ).rejects.toThrow("no readable text");
});

test("caps the text, and uses find to reach later passages", async () => {
  const filler = Array.from(
    { length: 400 },
    (_, index) => `<p>Filler paragraph number ${index} about the project.</p>`,
  );
  filler[300] = "<p>The Zephyr release shipped on 4 May.</p>";
  const html = filler.join("");

  const start = await fetchBody(html);
  expect(start.truncated).toBe(true);
  expect(start.text.length).toBeLessThanOrEqual(6_000);
  expect(start.text).not.toContain("Zephyr");

  const found = await fetchBody(html, { find: "the Zephyr release" });
  expect(found.truncated).toBe(true);
  expect(found.text.length).toBeLessThanOrEqual(6_000);
  expect(found.text).toContain("The Zephyr release shipped on 4 May.");
  expect(found.text).not.toContain("number 0 ");

  const missing = await fetchBody(html, { find: "quokka" });
  expect(missing.text).toStartWith("[No match");
  expect(missing.text).toContain("number 0 ");
});

test("stops downloading at the byte cap", async () => {
  let pulls = 0;
  const endless = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new TextEncoder().encode("abcdefghi "));
    },
  });

  const result = await fetchBody(endless, { type: "text/plain", maxBytes: 95 });
  expect(result.text).toHaveLength(95);
  expect(result.truncated).toBe(true);
  expect(pulls).toBeLessThan(20);
});

test("applies the timeout to a stalled body", async () => {
  const { context } = createFetcher(
    () =>
      new Response(new ReadableStream({ start() {} }), {
        headers: { "Content-Type": "text/html" },
      }),
  );

  await expect(
    fetchPage({ url: "https://example.com/" }, context, {
      timeoutMs: 20,
      resolveHost: async () => [{ address: PUBLIC_ADDRESS }],
    }),
  ).rejects.toThrow("Page request timed out after 20ms");
});

test("reports HTTP errors with a short excerpt", async () => {
  const { context } = createFetcher(
    () =>
      new Response(`<h1>Missing</h1>${"<p>x y</p>".repeat(2_000)}`, {
        status: 404,
        headers: { "Content-Type": "text/html" },
      }),
  );
  const error = await fetchPage({ url: "https://example.com/" }, context, {
    resolveHost: async () => [{ address: PUBLIC_ADDRESS }],
  }).catch((caught) => caught);

  expect(error.code).toBe("external_service_error");
  expect(error.message).toContain("status 404: # Missing");
  expect(error.message.length).toBeLessThan(260);
});

test.each([
  "http://localhost/",
  "http://app.localhost./",
  "http://printer.local/",
  "http://metadata.google.internal/",
  "http://127.0.0.1/",
  "http://0x7f.1/",
  "http://2130706433/",
  "http://0177.0.0.1/",
  "http://0.0.0.0/",
  "http://10.1.2.3/",
  "http://100.64.0.1/",
  "http://169.254.169.254/latest/meta-data",
  "http://172.31.0.1/",
  "http://192.168.1.1/",
  "http://224.0.0.1/",
  "http://255.255.255.255/",
  "http://[::]/",
  "http://[::1]/",
  "http://[fe80::1]/",
  "http://[fd00::1]/",
  "http://[ff02::1]/",
  "http://[::ffff:127.0.0.1]/",
  "http://[64:ff9b::7f00:1]/",
  "http://[2002:7f00:1::]/",
  "http://user:secret@example.com/",
  "file:///etc/passwd",
  "not a url",
])("refuses %s without a request", async (url) => {
  const { calls, context } = createFetcher(() => new Response("secret"));

  await expect(
    fetchPage({ url }, context, {
      resolveHost: async () => [{ address: PUBLIC_ADDRESS }],
    }),
  ).rejects.toMatchObject({ code: "validation_error" });
  expect(calls).toHaveLength(0);
});

test.each(["http://8.8.8.8/", "http://[2606:4700:4700::1111]/"])(
  "allows the public address %s",
  async (url) => {
    const { context } = createFetcher(
      () => new Response("ok", { headers: { "Content-Type": "text/plain" } }),
    );
    await expect(fetchPage({ url }, context)).resolves.toMatchObject({
      text: "ok",
    });
  },
);

test("refuses a name when any of its addresses is not public", async () => {
  const { calls, context } = createFetcher(() => new Response("secret"));

  await expect(
    fetchPage({ url: "https://rebind.example/" }, context, {
      resolveHost: async () => [
        { address: PUBLIC_ADDRESS },
        { address: "::ffff:10.0.0.1" },
      ],
    }),
  ).rejects.toThrow("only public internet hosts");
  expect(calls).toHaveLength(0);
});

test("reports a name that does not resolve", async () => {
  const { context } = createFetcher(() => new Response("x"));

  await expect(
    fetchPage({ url: "https://nope.example/" }, context, {
      resolveHost: async () => {
        throw new Error("ENOTFOUND");
      },
    }),
  ).rejects.toMatchObject({
    code: "external_service_error",
    message: "Could not resolve host: nope.example",
  });
});

test("follows redirects and rechecks every hop", async () => {
  const redirects: Record<string, string> = {
    "https://example.com/old": "/new",
    "https://example.com/evil": "http://inside.example/admin",
    "https://example.com/loop": "/loop",
  };
  const { calls, context } = createFetcher((url) =>
    redirects[url]
      ? new Response(null, { status: 302, headers: { Location: redirects[url] } })
      : new Response("arrived", { headers: { "Content-Type": "text/plain" } }),
  );
  const options = {
    resolveHost: async (hostname: string) => [
      { address: hostname === "inside.example" ? "10.0.0.5" : PUBLIC_ADDRESS },
    ],
  };

  await expect(
    fetchPage({ url: "https://example.com/old" }, context, options),
  ).resolves.toMatchObject({ url: "https://example.com/new", text: "arrived" });

  await expect(
    fetchPage({ url: "https://example.com/evil" }, context, options),
  ).rejects.toThrow("Refusing to fetch inside.example");
  expect(calls).not.toContain("http://inside.example/admin");

  calls.length = 0;
  await expect(
    fetchPage({ url: "https://example.com/loop" }, context, options),
  ).rejects.toThrow("redirected more than 5 times");
  expect(calls).toHaveLength(6);
});

test("the tool accepts an empty find", () => {
  expect(
    fetchPageTool.schema.parse({ url: " https://example.com ", find: "" }),
  ).toEqual({ url: "https://example.com", find: "" });
});
