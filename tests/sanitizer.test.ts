import { describe, expect, it } from "vitest";
import {
  detectDownloadHint,
  extractRpcIds,
  extractSafeHeaderKeys,
  sanitizeUrl,
  summarizeJsonTopLevel
} from "../src/browser/sanitizer.js";

describe("Probe network sanitizer", () => {
  it("redacts sensitive query parameters and credentials from URLs", () => {
    const res = sanitizeUrl(
      "https://user:secret@www.flowmusic.app/api/track?id=123&access_token=abc&apiKey=xyz&format=mp3"
    );
    expect(res.url).not.toContain("user:secret");
    expect(res.url).not.toContain("abc");
    expect(res.url).not.toContain("xyz");
    expect(res.url).toContain("id=123");
    expect(res.url).toContain("format=mp3");
    expect(res.url).toContain("access_token=%5BREDACTED%5D");
  });

  it("strips Cookie, Authorization, and X-Goog headers", () => {
    const safeKeys = extractSafeHeaderKeys({
      cookie: "SID=secret",
      authorization: "Bearer secret",
      "x-goog-authuser": "0",
      "x-api-key": "1234",
      "content-type": "application/json",
      accept: "*/*"
    });
    expect(safeKeys).toEqual(["accept", "content-type"]);
  });

  it("summarizes top-level JSON structure without leaking raw values or secrets", () => {
    const body = `)]}'\n{"trackId":"trk_1","tracks":[1,2],"authToken":"super-secret-jwt"}`;
    const summary = summarizeJsonTopLevel(body);
    expect(summary).toEqual({
      trackId: "string",
      tracks: "array(length=2)",
      authToken: "[REDACTED_FIELD]"
    });
  });

  it("detects audio download hints from MIME, extension, and headers", () => {
    const hint = detectDownloadHint(
      "https://cdn.example.com/audio/output.wav",
      "audio/wav",
      'attachment; filename="track.wav"'
    );
    expect(hint.isLikelyAudio).toBe(true);
    expect(hint.reasons).toContain("content-type:audio/wav");
    expect(hint.reasons).toContain("content-disposition-attachment");
    expect(hint.reasons).toContain("audio-extension");
  });

  it("does not misclassify CSS, images, or JS with inline/attachment filenames as audio", () => {
    expect(
      detectDownloadHint(
        "https://www.flowmusic.app/_next/static/css/app.css",
        "text/css; charset=utf-8",
        'inline; filename="app.css"'
      ).isLikelyAudio
    ).toBe(false);

    expect(
      detectDownloadHint(
        "https://www.flowmusic.app/_next/image?url=https%3A%2F%2Fmedia.flowmusic.app%2Flogo.png",
        "image/webp",
        'attachment; filename="logo.webp"'
      ).isLikelyAudio
    ).toBe(false);

    expect(
      detectDownloadHint(
        "https://media.flowmusic.app/assets/cover.jpg",
        "image/jpeg",
        null
      ).isLikelyAudio
    ).toBe(false);
  });

  it("extracts rpcids query param from Google batchexecute URLs", () => {
    expect(
      extractRpcIds("https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=ESY5D&rt=c")
    ).toBe("ESY5D");
    expect(extractRpcIds("https://www.flowmusic.app/__api/models")).toBeNull();
  });
});
