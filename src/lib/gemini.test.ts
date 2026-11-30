import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GeminiKeyError,
  GeminiQuotaError,
  GeminiUnavailableError,
  analyzeItem,
  answerFromSources,
  embedText,
  normalizeTags,
  removeInvalidCitations,
  stripMarkdown,
  validateGeminiApiKey,
} from "@/lib/gemini";

// Tests that aren't about retrying make one request and give up.
const noRetry = { waitsMs: [], deadlineMs: 60_000 };

describe("stripMarkdown", () => {
  it("turns the model's markdown list into plain lines (real output)", () => {
    const raw =
      "The following items are about it: * **[1] Refactoring UI:** shades for every color. * **[2] Laws of UX:** psychology principles.";
    expect(stripMarkdown(raw)).toBe(
      "The following items are about it:\n• [1] Refactoring UI: shades for every color.\n• [2] Laws of UX: psychology principles.",
    );
  });

  it("handles list markers at the start of lines", () => {
    expect(stripMarkdown("Matches:\n* **[1]** A\n- [2] B")).toBe("Matches:\n• [1] A\n• [2] B");
  });
});

describe("removeInvalidCitations", () => {
  it("keeps citations that point at a given item", () => {
    expect(removeInvalidCitations("pgvector [1] ve Refactoring UI [2].", 2)).toBe(
      "pgvector [1] ve Refactoring UI [2].",
    );
  });

  it("drops citations to items that weren't given", () => {
    expect(removeInvalidCitations("Bunu [1] ve [5] anlatıyor.", 2)).toBe("Bunu [1] ve anlatıyor.");
    expect(removeInvalidCitations("Kayıt [0].", 2)).toBe("Kayıt.");
  });
});

describe("embedding requests", () => {
  it("sends the title for documents but not for queries", async () => {
    const values = Array.from({ length: 768 }, () => 0.1);
    const fetchMock = vi.fn().mockImplementation(
      async () => new Response(JSON.stringify({ embedding: { values } }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await embedText("key", "body", "RETRIEVAL_DOCUMENT", { title: "Kart ödemesi", budget: noRetry });
    await embedText("key", "yazılım", "RETRIEVAL_QUERY", { title: "ignored", budget: noRetry });

    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));
    expect(bodies[0].title).toBe("Kart ödemesi");
    expect(bodies[1].title).toBeUndefined();
  });
});

describe("answer generation settings", () => {
  it("uses a low temperature and treats one-word input as a search", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "pgvector [1]" }] } }] })),
    );
    vi.stubGlobal("fetch", fetchMock);

    await answerFromSources("key", "yazılım", [{ title: "pgvector", description: "d", source: "", tags: [] }], {
      budget: noRetry,
    });

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.generationConfig.temperature).toBe(0.2);
    expect(body.contents[0].parts[0].text).toContain("search words");
  });

  // Search often matches an item through its Tags ("frontend" for "arayüz
  // geliştirme"); without them the model saw only the title and description
  // and said nothing was related.
  it("shows the model each item's tags", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "[1]" }] } }] })),
    );
    vi.stubGlobal("fetch", fetchMock);

    await answerFromSources("key", "arayüz geliştirme", [
      { title: "React useEffect", description: "When effects run.", source: "", tags: ["react", "frontend"] },
    ], { budget: noRetry });

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.contents[0].parts[0].text).toContain("[1] React useEffect\nWhen effects run.\nTags: react, frontend");
  });
});

// No test here talks to Google: fetch is replaced, so the suite spends no quota.
function mockFetch(...responses: Response[]) {
  const fetchMock = vi.fn();
  for (const response of responses) fetchMock.mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const generated = (text: string) => json({ candidates: [{ content: { parts: [{ text }] } }] });

afterEach(() => vi.unstubAllGlobals());

describe("analyzeItem", () => {
  it("gets tags and an image caption from a single request", async () => {
    const fetchMock = mockFetch(
      generated(
        '{"tags":["Design"," UI ","design"],"keywords":["Arayüz","frontend","frontend"],"caption":"A blue dashboard."}',
      ),
    );

    const result = await analyzeItem("key", {
      title: "Dashboard idea",
      description: "",
      image: { data: "aGVsbG8=", mimeType: "image/png" },
    }, { budget: noRetry });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      tags: ["design", "ui"],
      keywords: ["arayüz", "frontend"],
      questions: [],
      imageCaption: "A blue dashboard.",
    });
  });

  it("sends the user's key, never one from the server environment", async () => {
    const fetchMock = mockFetch(generated('{"tags":["a"]}'));
    await analyzeItem("user-key-123", { title: "t", description: "d" }, { budget: noRetry });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("user-key-123");
  });

  it("returns no caption when there is no image", async () => {
    mockFetch(generated('{"tags":["a"],"caption":"ignored"}'));
    const result = await analyzeItem("key", { title: "t", description: "d" }, { budget: noRetry });
    expect(result.imageCaption).toBeNull();
  });
});

describe("error classification", () => {
  it("turns 429 into GeminiQuotaError", async () => {
    mockFetch(json({ error: {} }, 429));
    await expect(embedText("key", "q", "RETRIEVAL_QUERY", { budget: noRetry })).rejects.toBeInstanceOf(GeminiQuotaError);
  });

  it("turns an invalid key into GeminiKeyError", async () => {
    mockFetch(json({ error: { details: [{ reason: "API_KEY_INVALID" }] } }, 400));
    await expect(embedText("key", "q", "RETRIEVAL_QUERY", { budget: noRetry })).rejects.toBeInstanceOf(GeminiKeyError);
  });

  it("rejects embeddings of the wrong size", async () => {
    mockFetch(json({ embedding: { values: [0.1, 0.2] } }));
    await expect(embedText("key", "q", "RETRIEVAL_QUERY", { budget: noRetry })).rejects.toThrow("unexpected shape");
  });
});

describe("validateGeminiApiKey", () => {
  it("is true for a working key and false for a rejected one", async () => {
    mockFetch(json({ models: [] }), json({}, 400));
    await expect(validateGeminiApiKey("good")).resolves.toBe(true);
    await expect(validateGeminiApiKey("bad")).resolves.toBe(false);
  });
});

describe("answerFromSources", () => {
  it("doesn't call Gemini when there is nothing to answer from", async () => {
    const fetchMock = mockFetch();
    await expect(answerFromSources("key", "q", [], { budget: noRetry })).resolves.toMatch(/Nothing/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("normalizeTags", () => {
  it("lowercases, trims, de-duplicates and caps at four", () => {
    expect(normalizeTags(["A", "a ", "b", "", 3, "c", "d", "e"])).toEqual(["a", "b", "c", "d"]);
  });

  it("ignores non-arrays", () => {
    expect(normalizeTags("nope")).toEqual([]);
  });
});

describe("retrying when Gemini is overloaded", () => {
  const vector = { embedding: { values: Array.from({ length: 768 }, () => 0.1) } };
  const budget = { waitsMs: [1_000, 3_000], deadlineMs: 25_000 };

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("succeeds when a 503 is followed by a 200", async () => {
    const fetchMock = mockFetch(json({ error: {} }, 503), json(vector));

    const result = embedText("key", "q", "RETRIEVAL_QUERY", { budget });
    await vi.runAllTimersAsync();

    await expect(result).resolves.toHaveLength(768);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("gives up with GeminiUnavailableError after the last retry", async () => {
    const fetchMock = mockFetch(json({}, 503), json({}, 503), json({}, 503), json(vector));

    const result = expect(embedText("key", "q", "RETRIEVAL_QUERY", { budget })).rejects.toBeInstanceOf(
      GeminiUnavailableError,
    );
    await vi.runAllTimersAsync();

    await result;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([500, 504])("retries a %i the same way", async (status) => {
    const fetchMock = mockFetch(json({}, status), json(vector));

    const result = embedText("key", "q", "RETRIEVAL_QUERY", { budget });
    await vi.runAllTimersAsync();

    await expect(result).resolves.toHaveLength(768);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    [429, GeminiQuotaError],
    [401, GeminiKeyError],
    [403, GeminiKeyError],
  ])("never retries a %i", async (status, errorClass) => {
    const fetchMock = mockFetch(json({}, status), json(vector));

    const result = expect(embedText("key", "q", "RETRIEVAL_QUERY", { budget })).rejects.toBeInstanceOf(errorClass);
    await vi.runAllTimersAsync();

    await result;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never retries a try that timed out", async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
    fetchMock.mockResolvedValueOnce(json(vector));
    vi.stubGlobal("fetch", fetchMock);

    const result = expect(embedText("key", "q", "RETRIEVAL_QUERY", { budget })).rejects.toThrow("timed out");
    await vi.runAllTimersAsync();

    await result;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // A request that only ends when its signal aborts, like a Gemini that hangs.
  const hangingFetch = () =>
    vi.fn((_url: string, init: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      });
    });

  it("aborts a call still running at its deadline", async () => {
    const fetchMock = hangingFetch();
    vi.stubGlobal("fetch", fetchMock);
    let settled = false;

    const result = embedText("key", "q", "RETRIEVAL_QUERY", {
      budget: { waitsMs: [1_000], deadlineMs: 3_000 },
    }).finally(() => (settled = true));
    const outcome = expect(result).rejects.toBeInstanceOf(GeminiUnavailableError);

    await vi.advanceTimersByTimeAsync(2_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await outcome;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("doesn't start a retry whose wait would pass the deadline", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => json({}, 503));
    vi.stubGlobal("fetch", fetchMock);
    let settled = false;

    // The 3 s wait before the second retry would end at 4 s, past the 3 s deadline.
    const result = embedText("key", "q", "RETRIEVAL_QUERY", {
      budget: { waitsMs: [1_000, 3_000], deadlineMs: 3_000 },
    }).finally(() => (settled = true));
    const outcome = expect(result).rejects.toBeInstanceOf(GeminiUnavailableError);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(true);

    await outcome;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

