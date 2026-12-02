import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import { loadConfig } from "../src/shared/config.js";
import { validateMimeFile } from "../src/security/mimeValidator.js";
import { createZip } from "../src/worker/archive.js";
import {
  archiveEntryName,
  convertAudio,
  convertImage,
  copyDocument,
} from "../src/worker/converters.js";
import {
  assertValidJobData,
  processConversionJob,
  type ConversionJobDependencies,
} from "../src/worker/processJob.js";

const ffmpegAvailable =
  spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

function createWavBuffer(durationSeconds = 0.2, sampleRate = 8000): Buffer {
  const samples = Math.floor(durationSeconds * sampleRate);
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataSize, 40);

  return buffer;
}

const pdfFixture = Buffer.from(
  "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
);

describe("converters", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "fcp-converters-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("downscales and re-encodes images as JPEG", async () => {
    const input = path.join(root, "input.png");
    const output = path.join(root, "output.jpg");
    await sharp({
      create: { width: 3000, height: 2000, channels: 4, background: "#ff0000" },
    })
      .png()
      .toFile(input);

    await convertImage(input, output);

    const metadata = await sharp(output).metadata();
    expect(metadata.format).toBe("jpeg");
    expect(metadata.width).toBeLessThanOrEqual(1920);
    expect(metadata.height).toBeLessThanOrEqual(1080);
  });

  it("copies documents byte-for-byte", async () => {
    const input = path.join(root, "input.pdf");
    const output = path.join(root, "output.pdf");
    await writeFile(input, pdfFixture);

    await copyDocument(input, output);

    expect(await readFile(output)).toEqual(pdfFixture);
  });

  it.skipIf(!ffmpegAvailable)("transcodes WAV audio to MP3", async () => {
    const input = path.join(root, "input.wav");
    const output = path.join(root, "output.mp3");
    await writeFile(input, createWavBuffer());

    await convertAudio(input, output);

    const bytes = await readFile(output);
    expect(bytes.subarray(0, 3).toString("latin1")).toMatch(/^(ID3|[\xff\xfb\xf3])/);
    expect((await stat(output)).size).toBeGreaterThan(0);
  });

  it("builds safe, indexed archive names", () => {
    expect(archiveEntryName("../../My Photo!.PNG", "image", 0)).toBe("001-My_Photo.jpg");
    expect(archiveEntryName(".hidden.csv", "csv", 4)).toBe("005-hidden.csv");
    expect(archiveEntryName("", "pdf", 9)).toBe("010-file.pdf");
  });
});

describe("createZip", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "fcp-zip-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("rejects an empty archive", async () => {
    await expect(createZip([], path.join(root, "empty.zip"))).rejects.toThrow(
      "empty archive",
    );
  });

  it("stores entries under their safe names", async () => {
    const first = path.join(root, "a.txt");
    const second = path.join(root, "b.txt");
    const zipPath = path.join(root, "out.zip");
    await writeFile(first, "alpha");
    await writeFile(second, "beta");

    await createZip(
      [
        { sourcePath: first, name: "001-a.txt" },
        { sourcePath: second, name: "002-b.txt" },
      ],
      zipPath,
    );

    const zip = new AdmZip(zipPath);
    expect(zip.getEntries().map((entry) => entry.entryName)).toEqual([
      "001-a.txt",
      "002-b.txt",
    ]);
    expect(zip.readAsText("001-a.txt")).toBe("alpha");
    expect(zip.readAsText("002-b.txt")).toBe("beta");
  });

  it("rejects instead of hanging when an entry is missing", async () => {
    await expect(
      createZip(
        [{ sourcePath: path.join(root, "missing.txt"), name: "missing.txt" }],
        path.join(root, "broken.zip"),
      ),
    ).rejects.toThrow();
  }, 5000);
});

describe("processConversionJob", () => {
  let root: string;
  let config: ReturnType<typeof loadConfig>;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "fcp-worker-"));
    config = loadConfig({
      TMP_DIR: path.join(root, "tmp"),
      MAX_BATCH_FILES: "4",
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function dependenciesFor(
    fixtures: Record<string, Buffer>,
    uploaded: { key?: string; path?: string } = {},
  ): ConversionJobDependencies {
    return {
      download: async (key, destination) => {
        const fixture = fixtures[key];
        if (!fixture) throw new Error(`missing fixture ${key}`);
        await writeFile(destination, fixture);
      },
      upload: async (key, filePath) => {
        uploaded.key = key;
        uploaded.path = path.join(root, "result.zip");
        await copyFile(filePath, uploaded.path);
      },
      validate: validateMimeFile,
    };
  }

  it("converts a mixed batch into one zip and cleans the work directory", async () => {
    const image = await sharp({
      create: { width: 320, height: 240, channels: 3, background: "#2266ff" },
    })
      .png()
      .toBuffer();

    const fixtures: Record<string, Buffer> = {
      "uploads/photo.png": image,
      "uploads/data.csv": Buffer.from("name,age\nAlice,30\n"),
      "uploads/document.pdf": pdfFixture,
      ...(ffmpegAvailable ? { "uploads/tone.wav": createWavBuffer() } : {}),
    };

    const uploaded: { key?: string; path?: string } = {};
    const result = await processConversionJob(
      {
        jobId: "mixed-batch",
        keys: Object.keys(fixtures),
        targetKey: "converted/mixed-batch.zip",
      },
      config,
      dependenciesFor(fixtures, uploaded),
    );

    expect(result).toBe("converted/mixed-batch.zip");
    expect(uploaded.key).toBe("converted/mixed-batch.zip");
    expect(uploaded.path).toBeDefined();

    const zip = new AdmZip(uploaded.path);
    const names = zip.getEntries().map((entry) => entry.entryName).sort();
    expect(names[0]).toBe("001-photo.jpg");
    expect(names[1]).toBe("002-data.csv");
    expect(names[2]).toBe("003-document.pdf");
    if (ffmpegAvailable) expect(names[3]).toBe("004-tone.mp3");

    const imageMeta = await sharp(zip.readFile("001-photo.jpg")!).metadata();
    expect(imageMeta.format).toBe("jpeg");
    expect(zip.readAsText("002-data.csv")).toBe("name,age\nAlice,30\n");
    expect(zip.readFile("003-document.pdf")).toEqual(pdfFixture);

    await expect(stat(path.join(root, "tmp", "mixed-batch"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("fails on spoofed executables and still cleans up", async () => {
    const fixtures: Record<string, Buffer> = {
      "uploads/innocent.png": await sharp({
        create: { width: 8, height: 8, channels: 3, background: "#fff" },
      })
        .png()
        .toBuffer(),
      "uploads/evil.png": Buffer.from("#!/bin/sh\necho pwned\n"),
    };

    await expect(
      processConversionJob(
        {
          jobId: "spoofed",
          keys: Object.keys(fixtures),
          targetKey: "converted/spoofed.zip",
        },
        config,
        dependenciesFor(fixtures),
      ),
    ).rejects.toThrow(/Executable header/);

    await expect(stat(path.join(root, "tmp", "spoofed"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("rejects unsafe job payloads", () => {
    const base = {
      jobId: "safe-id",
      keys: ["uploads/a.png"],
      targetKey: "converted/safe-id.zip",
    };

    expect(() => assertValidJobData(null, config)).toThrow("expected an object");
    expect(() => assertValidJobData({ ...base, jobId: "../escape" }, config)).toThrow(
      "jobId",
    );
    expect(() => assertValidJobData({ ...base, keys: [] }, config)).toThrow(
      "at least one",
    );
    expect(() => assertValidJobData({ ...base, keys: ["../etc/passwd"] }, config)).toThrow(
      "unsafe source key",
    );
    expect(() =>
      assertValidJobData(
        {
          ...base,
          keys: Array.from({ length: 5 }, (_value, index) => `uploads/${index}.png`),
        },
        config,
      ),
    ).toThrow("at most 4 files");
    expect(() =>
      assertValidJobData({ ...base, targetKey: "converted/../../etc/passwd.zip" }, config),
    ).toThrow("unsafe target key");
    expect(() => assertValidJobData(base, config)).not.toThrow();
  });
});
