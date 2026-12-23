import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

import { ToolError, type ToolContext } from "../base";

export type FetchPageInput = {
  url: string;
  find?: string;
};

export type FetchPageResult = {
  url: string;
  title: string | null;
  text: string;
  truncated: boolean;
};

type ResolveHost = (hostname: string) => Promise<{ address: string }[]>;

type FetchPageOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  maxTextLength?: number;
  resolveHost?: ResolveHost;
};

const PAGE_REQUEST_TIMEOUT_MS = 10_000;
const MAX_DOWNLOAD_BYTES = 2_000_000;
const MAX_TEXT_LENGTH = 6_000;
const MAX_ERROR_EXCERPT_LENGTH = 200;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// --- Shared HTTP helpers -------------------------------------------------

/** Runs `work` under one deadline that also covers reading the body. */
export async function withTimeout<T>(
  label: string,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(
        new ToolError(
          "external_service_error",
          `${label} timed out after ${timeoutMs}ms`,
        ),
      );
      controller.abort();
    }, timeoutMs);
  });

  try {
    return await Promise.race([work(controller.signal), expired]);
  } catch (error) {
    if (error instanceof ToolError) {
      throw error;
    }

    throw new ToolError(
      "external_service_error",
      `${label} failed: ${clip(String(error), MAX_ERROR_EXCERPT_LENGTH)}`,
    );
  } finally {
    clearTimeout(timeoutHandle);
  }
}

export async function readBody(res: Response, maxBytes = MAX_DOWNLOAD_BYTES) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  const reader = res.body?.getReader();

  while (reader) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    const remaining = maxBytes - size;
    chunks.push(value.subarray(0, remaining));
    size += Math.min(value.length, remaining);
    if (value.length > remaining) {
      truncated = true;
      reader.cancel().catch(() => {});
      break;
    }
  }

  const bytes = Buffer.concat(chunks);
  const charset =
    /charset=["']?([\w-]+)/i.exec(res.headers.get("content-type") ?? "")?.[1] ??
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(
      bytes.subarray(0, 2048).toString("latin1"),
    )?.[1];

  return { text: decodeBytes(bytes, charset ?? "utf-8"), truncated };
}

function decodeBytes(bytes: Uint8Array, charset: string) {
  try {
    return new TextDecoder(charset as "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

function clip(value: string, maxLength: number) {
  return value.length > maxLength
    ? `${value.slice(0, maxLength).trimEnd()}…`
    : value;
}

/** A short plain-text version of an error body, so it cannot flood the context. */
export async function excerptErrorBody(body: string) {
  const { text } = await htmlToText(body);
  return clip(text.replace(/\s+/g, " "), MAX_ERROR_EXCERPT_LENGTH);
}

// --- Public-address checks -----------------------------------------------

const nonPublicIpv4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  nonPublicIpv4.addSubnet(network, prefix, "ipv4");
}

// Only 2000::/3 is global unicast, so everything else (loopback, link-local,
// unique-local, multicast, IPv4-mapped, NAT64) is refused by omission.
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");
const reservedIpv6 = new BlockList();
reservedIpv6.addSubnet("2001::", 23, "ipv6"); // includes Teredo
reservedIpv6.addSubnet("2001:db8::", 32, "ipv6");
reservedIpv6.addSubnet("2002::", 16, "ipv6"); // 6to4 embeds an IPv4 address
reservedIpv6.addSubnet("3fff::", 20, "ipv6");

function isPublicAddress(address: string) {
  switch (isIP(address)) {
    case 4:
      return !nonPublicIpv4.check(address, "ipv4");
    case 6:
      return (
        globalIpv6.check(address, "ipv6") && !reservedIpv6.check(address, "ipv6")
      );
    default:
      return false;
  }
}

function parsePageUrl(rawUrl: string, base?: URL) {
  let url: URL;
  try {
    url = new URL(rawUrl, base);
  } catch {
    throw new ToolError(
      "validation_error",
      `Invalid URL: ${clip(rawUrl, 200)}. Pass a full http(s) URL.`,
    );
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ToolError(
      "validation_error",
      "Only http and https URLs can be fetched",
    );
  }

  if (url.username || url.password) {
    throw new ToolError(
      "validation_error",
      "URLs containing credentials are not allowed",
    );
  }

  return url;
}

// The address is checked here but fetch resolves the name again, so a host that
// changes its DNS answer in between (DNS rebinding) can still get past this.
async function assertPublicHost(url: URL, resolveHost: ResolveHost) {
  // URL has already normalised forms such as 0x7f.1 and 2130706433.
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const refusal = new ToolError(
    "validation_error",
    `Refusing to fetch ${clip(hostname, 100)}: only public internet hosts are allowed`,
  );

  if (isIP(hostname)) {
    if (!isPublicAddress(hostname)) {
      throw refusal;
    }
    return;
  }

  if (/(^|\.)(localhost|local|internal)$/.test(hostname)) {
    throw refusal;
  }

  let addresses: { address: string }[] = [];
  try {
    addresses = await resolveHost(hostname);
  } catch {
    // Reported below, together with an empty answer.
  }

  if (addresses.length === 0) {
    throw new ToolError(
      "external_service_error",
      `Could not resolve host: ${clip(hostname, 100)}`,
    );
  }

  if (!addresses.every(({ address }) => isPublicAddress(address))) {
    throw refusal;
  }
}

async function fetchPublicUrl(
  startUrl: URL,
  context: ToolContext,
  resolveHost: ResolveHost,
  signal: AbortSignal,
) {
  let url = startUrl;

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    await assertPublicHost(url, resolveHost);
    signal.throwIfAborted();

    const res = await context.fetch(url, {
      headers: {
        Accept: "text/html,application/xhtml+xml,application/json,text/*;q=0.9",
        "Accept-Language": "en-US,en;q=0.9",
        "User-Agent": "locallm-assist/1.0",
      },
      redirect: "manual",
      signal,
    });

    const location = res.headers.get("location");
    if (!REDIRECT_STATUSES.has(res.status) || !location) {
      return { url, res };
    }

    res.body?.cancel().catch(() => {});
    url = parsePageUrl(location, url);
  }

  throw new ToolError(
    "external_service_error",
    `Page redirected more than ${MAX_REDIRECTS} times`,
  );
}

// --- HTML to text --------------------------------------------------------

// Named entities for U+00A0 to U+00FF, in code point order.
const LATIN1_ENTITIES =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
const NAMED_ENTITIES = new Map<string, string>([
  ...LATIN1_ENTITIES.split(" ").map(
    (name, index) => [name, String.fromCharCode(0xa0 + index)] as const,
  ),
  ...Object.entries({
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    ndash: "–",
    mdash: "—",
    lsquo: "‘",
    rsquo: "’",
    ldquo: "“",
    rdquo: "”",
    hellip: "…",
    bull: "•",
    euro: "€",
    trade: "™",
    minus: "−",
    le: "≤",
    ge: "≥",
    ne: "≠",
    larr: "←",
    rarr: "→",
    ensp: " ",
    emsp: " ",
    thinsp: " ",
    zwnj: "",
    zwj: "",
  }),
]);

/** HTMLRewriter hands out raw text and attributes, so entities are decoded here. */
export function decodeEntities(value: string) {
  return value.replace(
    /&(?:#x([\da-f]{1,6})|#(\d{1,7})|([a-z][a-z\d]*));/gi,
    (entity, hex?: string, decimal?: string, name?: string) => {
      if (name) {
        return NAMED_ENTITIES.get(name) ?? entity;
      }

      const codePoint = hex ? parseInt(hex, 16) : Number(decimal);
      return codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : "\ufffd";
    },
  );
}

const NEVER_TEXT_TAGS =
  "script style noscript svg template iframe title".split(" ");
const PAGE_CHROME_TAGS = "nav header footer aside form".split(" ");
const BLOCK_TAGS = new Set(
  "p div section article main ul ol dl dt dd table tr pre blockquote figure figcaption details summary address hr br".split(
    " ",
  ),
);
const MIN_MAIN_TEXT_LENGTH = 200;
const PRE_SPACE = "\ue000";

function tidyText(raw: string) {
  return decodeEntities(raw)
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replaceAll(PRE_SPACE, " ")
    .trim();
}

async function extractText(html: string, droppedTags: Set<string>) {
  let title = "";
  let titleDone = false;
  let allText = "";
  let mainText = "";
  let droppedDepth = 0;
  let mainDepth = 0;
  let preDepth = 0;
  // True just after "- " or "# ", so <li><p>text</p></li> stays on one line.
  let afterMarker = false;

  const emit = (text: string) => {
    allText += text;
    if (mainDepth > 0) {
      mainText += text;
    }
  };

  await new HTMLRewriter()
    .on("title", {
      text(text) {
        if (!titleDone) {
          title += text.text;
          titleDone = text.lastInTextNode && title.trim() !== "";
        }
      },
    })
    .on("*", {
      element(element) {
        const tag = element.tagName.toLowerCase();
        const isDropped = droppedTags.has(tag);
        const isMain =
          tag === "main" ||
          tag === "article" ||
          element.getAttribute("role") === "main";
        const isPre = tag === "pre";
        const isHeading = /^h[1-6]$/.test(tag);
        const isBlock = BLOCK_TAGS.has(tag);

        if (isDropped || isMain || isPre || isHeading || isBlock) {
          try {
            element.onEndTag(() => {
              if (isDropped) droppedDepth -= 1;
              if (droppedDepth === 0 && (isBlock || isHeading)) {
                emit("\n");
                afterMarker = false;
              }
              if (isMain) mainDepth -= 1;
              if (isPre) preDepth -= 1;
            });
            if (isDropped) droppedDepth += 1;
            if (isMain) mainDepth += 1;
            if (isPre) preDepth += 1;
          } catch {
            // Void and self-closing elements have no end tag and no content.
          }
        }

        if (droppedDepth > 0) {
          return;
        }

        if (tag === "li") {
          emit("\n- ");
          afterMarker = true;
        } else if (isHeading) {
          emit(`\n\n${"#".repeat(Number(tag[1]))} `);
          afterMarker = true;
        } else if (isBlock && !afterMarker) {
          emit("\n");
        } else if (tag === "td" || tag === "th") {
          emit(" ");
        }
      },
    })
    .onDocument({
      text(text) {
        if (droppedDepth > 0 || !text.text) {
          return;
        }

        emit(
          preDepth > 0
            ? text.text.replaceAll("\t", "  ").replaceAll(" ", PRE_SPACE)
            : text.text.replace(/\s+/g, " "),
        );
        if (text.text.trim()) {
          afterMarker = false;
        }
      },
    })
    .transform(new Response(html))
    .text();

  const tidyAll = tidyText(allText);
  const tidyMain = tidyText(mainText);
  const useMain =
    tidyMain.length >= Math.max(MIN_MAIN_TEXT_LENGTH, tidyAll.length / 5);

  return {
    title: decodeEntities(title).replace(/\s+/g, " ").trim() || null,
    text: useMain ? tidyMain : tidyAll,
  };
}

async function htmlToText(html: string) {
  const page = await extractText(
    html,
    new Set([...NEVER_TEXT_TAGS, ...PAGE_CHROME_TAGS]),
  );

  // Some sites wrap the whole page in a <form> or <header>.
  return page.text ? page : extractText(html, new Set(NEVER_TEXT_TAGS));
}

// --- Passage selection ---------------------------------------------------

const PASSAGE_LENGTH = 500;
const PASSAGE_GAP = "\n[...]\n";

function splitPassages(text: string) {
  const passages: string[] = [];
  let current = "";

  for (const line of text.split("\n")) {
    if (current && current.length + line.length + 1 > PASSAGE_LENGTH) {
      passages.push(current);
      current = "";
    }

    current = current ? `${current}\n${line}` : line;
    while (current.length > PASSAGE_LENGTH) {
      const space = current.lastIndexOf(" ", PASSAGE_LENGTH);
      const cut = space > PASSAGE_LENGTH / 2 ? space : PASSAGE_LENGTH;
      passages.push(current.slice(0, cut));
      current = current.slice(cut);
    }
  }

  if (current) {
    passages.push(current);
  }

  return passages;
}

/** Returns the passages that best match the words of `find`, in page order. */
function selectPassages(text: string, find: string, maxLength: number) {
  const words = [
    ...new Set(find.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []),
  ];
  const passages = splitPassages(text);
  const lowered = passages.map((passage) => passage.toLowerCase());
  const scores = passages.map(() => 0);

  for (const word of words) {
    const matches = lowered.flatMap((passage, index) =>
      passage.includes(word) ? [index] : [],
    );
    // Rare words say more about where the answer is than common ones.
    const weight = Math.log(1 + passages.length / matches.length);
    for (const index of matches) {
      scores[index]! += weight;
    }
  }

  const bestScore = Math.max(0, ...scores);
  if (bestScore === 0) {
    return null;
  }

  const ranked = scores
    .map((score, index) => ({ score, index }))
    .filter(({ score }) => score >= bestScore / 2)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const selected = new Set<number>();
  let length = 0;

  for (const { index } of ranked) {
    for (const candidate of [index, index + 1, index - 1]) {
      const passage = passages[candidate];
      if (passage === undefined || selected.has(candidate)) {
        continue;
      }

      const cost = passage.length + PASSAGE_GAP.length;
      if (length + cost <= maxLength) {
        selected.add(candidate);
        length += cost;
      }
    }
  }

  return [...selected]
    .sort((a, b) => a - b)
    .map((index, position, indexes) => {
      const isAdjacent = position > 0 && indexes[position - 1] === index - 1;
      const separator = position === 0 ? "" : isAdjacent ? "\n" : PASSAGE_GAP;
      return separator + passages[index]!.trim();
    })
    .join("");
}

// --- Tool entry point ----------------------------------------------------

export async function fetchPage(
  input: FetchPageInput,
  context: ToolContext,
  options: FetchPageOptions = {},
): Promise<FetchPageResult> {
  const timeoutMs = options.timeoutMs ?? PAGE_REQUEST_TIMEOUT_MS;
  const maxTextLength = options.maxTextLength ?? MAX_TEXT_LENGTH;
  const resolveHost =
    options.resolveHost ?? ((hostname) => lookup(hostname, { all: true }));
  const startUrl = parsePageUrl(input.url);

  const page = await withTimeout("Page request", timeoutMs, async (signal) => {
    const { url, res } = await fetchPublicUrl(
      startUrl,
      context,
      resolveHost,
      signal,
    );
    const contentType = (res.headers.get("content-type") ?? "")
      .split(";")[0]!
      .trim()
      .toLowerCase();
    const isHtml = /^(text\/html|application\/xhtml\+xml)$/.test(contentType);
    const isText =
      isHtml || /^(text\/.+|application\/(.+\+)?json)$/.test(contentType);

    if (!isText) {
      res.body?.cancel().catch(() => {});
      throw new ToolError(
        "external_service_error",
        res.ok
          ? `Cannot read content type ${clip(contentType, 100) || "(none)"}: only HTML, text and JSON pages are supported`
          : `Page request failed with status ${res.status}`,
      );
    }

    const body = await readBody(res, options.maxBytes);
    if (!res.ok) {
      throw new ToolError(
        "external_service_error",
        `Page request failed with status ${res.status}: ${(await excerptErrorBody(body.text)) || "(empty body)"}`,
      );
    }

    return { url, isHtml, body };
  });

  const { title, text } = page.isHtml
    ? await htmlToText(page.body.text)
    : { title: null, text: page.body.text.trim() };

  if (!text) {
    throw new ToolError(
      "external_service_error",
      "Page has no readable text; it may need JavaScript. Try another source.",
    );
  }

  let visibleText = text;
  if (text.length > maxTextLength) {
    const start = text.slice(0, maxTextLength).trimEnd();
    visibleText = input.find
      ? (selectPassages(text, input.find, maxTextLength) ??
        `[No match for the "find" words; this is the start of the page]\n${start}`)
      : start;
  }

  return {
    url: page.url.toString(),
    title: title && clip(title, 200),
    text: visibleText,
    truncated: page.body.truncated || text.length > maxTextLength,
  };
}
