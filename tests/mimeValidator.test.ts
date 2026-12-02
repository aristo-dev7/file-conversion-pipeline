import { describe, expect, it } from "vitest";
import sharp from "sharp";
import {
  ALLOWED_AUDIO_TYPES,
  ALLOWED_DOCUMENT_TYPES,
  ALLOWED_IMAGE_TYPES,
  EXECUTABLE_HEADERS,
  isAllowedUploadMime,
  normalizeMimeType,
  validateMime,
} from "../src/security/mimeValidator.js";

async function imageBuffer(format: "jpeg" | "png" | "gif" | "webp"): Promise<Buffer> {
  return sharp({
    create: { width: 8, height: 8, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0.5 } },
  })
    .toFormat(format)
    .toBuffer();
}

const pdfBuffer = Buffer.from(
  "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
);

describe("validateMime", () => {
  it.each(["jpeg", "png", "gif", "webp"] as const)("accepts real %s images", async (format) => {
    const result = await validateMime(await imageBuffer(format));

    expect(result.valid).toBe(true);
    expect(result.category).toBe("image");
    expect(result.mimeType).toBe(`image/${format}`);
  });

  it("accepts PDF documents", async () => {
    const result = await validateMime(pdfBuffer);
    expect(result).toMatchObject({
      valid: true,
      mimeType: "application/pdf",
      category: "pdf",
    });
  });

  it.each([
    ["comma", "name,age\nAlice,30\nBob,25\n"],
    ["semicolon", "name;age\nAlice;30\n"],
    ["tab", "name\tage\nAlice\t30\n"],
    ["quoted comma", 'name,note\nAlice,"hello, world"\n'],
    ["BOM", "\uFEFFname,age\nAlice,30\n"],
  ])("accepts %s separated CSV text", async (_label, csv) => {
    const result = await validateMime(Buffer.from(csv, "utf8"));
    expect(result).toMatchObject({ valid: true, mimeType: "text/csv", category: "csv" });
  });

  it("ignores the truncated last row of a sampled read", async () => {
    const csv = `${"a,b\n"}${"1,2\n".repeat(20_000)}partial,row`;
    const sample = Buffer.from(csv, "utf8").subarray(0, 64 * 1024);

    const result = await validateMime(sample, { truncated: true });
    expect(result.valid).toBe(true);
    expect(result.category).toBe("csv");
  });

  it("accepts a sample that ends mid-UTF-8 character", async () => {
    const head = Buffer.from("name,city\nAlice,Zürich\n", "utf8");
    const partialCharacter = Buffer.from([0xe2, 0x82]); // first bytes of the euro sign
    const padding = Buffer.alloc(64 * 1024 - head.length - partialCharacter.length, 0x20);
    const sample = Buffer.concat([head, padding, partialCharacter]);

    const result = await validateMime(sample, { truncated: true });
    expect(result.valid).toBe(true);
    expect(result.category).toBe("csv");
  });

  it.each([
    ["shebang", "#!/bin/sh\n"],
    ["PE", "MZ\u0000\u0001"],
    ["ELF", "\u007fELF\u0002\u0001"],
    ["Java class", "\u00ca\u00fe\u00ba\u00be"],
  ])("rejects %s executables", async (_label, content) => {
    const result = await validateMime(Buffer.from(content, "latin1"));
    expect(result.valid).toBe(false);
    expect(result.reason).toContain("Executable header");
  });

  it("rejects empty, random, and non-CSV text", async () => {
    await expect(validateMime(Buffer.alloc(0))).resolves.toMatchObject({
      valid: false,
      reason: "File is empty",
    });
    await expect(validateMime(Buffer.alloc(32, 0x41))).resolves.toMatchObject({
      valid: false,
    });
    await expect(validateMime(Buffer.from("just some prose without delimiters"))).resolves.toMatchObject({
      valid: false,
      mimeType: null,
    });
  });

  it("rejects inconsistent CSV column counts", async () => {
    const result = await validateMime(Buffer.from("a,b\n1,2,3\n"));
    expect(result.valid).toBe(false);
  });

  it("rejects invalid UTF-8 that otherwise looks delimiter-separated", async () => {
    const buffer = Buffer.concat([Buffer.from("a,b\n"), Buffer.from([0xff, 0xfe]), Buffer.from(",x\n")]);
    const result = await validateMime(buffer);
    expect(result.valid).toBe(false);
  });

  it("detects content by bytes, not by filename", async () => {
    const png = await imageBuffer("png");
    const result = await validateMime(png);
    expect(result.mimeType).toBe("image/png");
  });
});

describe("mime helpers", () => {
  it("exposes the allow-list", () => {
    expect(ALLOWED_IMAGE_TYPES).toContain("image/webp");
    expect(ALLOWED_AUDIO_TYPES).toContain("audio/ogg");
    expect(ALLOWED_DOCUMENT_TYPES).toContain("text/csv");
  });

  it("contains all executable signatures", () => {
    expect(EXECUTABLE_HEADERS).toEqual(
      expect.arrayContaining(["2321", "4d5a", "7f454c46"]),
    );
  });

  it("normalizes aliases and parameters", () => {
    expect(normalizeMimeType("Audio/X-Wav; codecs=1")).toBe("audio/wav");
    expect(normalizeMimeType("text/csv; charset=utf-8")).toBe("text/csv");
    expect(isAllowedUploadMime("IMAGE/PNG")).toBe(true);
    expect(isAllowedUploadMime("application/zip")).toBe(false);
  });
});
