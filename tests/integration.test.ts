import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeleteObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import AdmZip from "adm-zip";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildServer,
  createApiDependencies,
  type ApiDependencies,
} from "../src/api/server.js";
import { loadConfig, type AppConfig } from "../src/shared/config.js";
import {
  createS3Client,
  ensureBucket,
} from "../src/shared/s3.js";
import { createConversionWorker } from "../src/worker/index.js";
import type { Worker } from "bullmq";
import type { ConversionJobData } from "../src/shared/queue.js";

const runIntegration = process.env.RUN_INTEGRATION === "1";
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
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

describe.skipIf(!runIntegration)("integration pipeline (S3-compatible + Redis)", () => {
  let root: string;
  let config: AppConfig;
  let api: ApiDependencies;
  let server: ReturnType<typeof buildServer>;
  let worker: Worker<ConversionJobData>;
  let uploadClient: S3Client;
  const uploadedKeys: string[] = [];
  const resultKeys: string[] = [];

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "fcp-integration-"));
    config = loadConfig();
    api = await createApiDependencies(config);
    server = buildServer(api, { logger: false });

    uploadClient = createS3Client(config.s3);
    await ensureBucket(uploadClient, config.s3.bucket);
    worker = createConversionWorker(config, uploadClient);
    await worker.waitUntilReady();
  }, 30_000);

  afterAll(async () => {
    await server?.close();
    await worker?.close();

    const cleanup = [...uploadedKeys, ...resultKeys].map((key) =>
      uploadClient
        .send(new DeleteObjectCommand({ Bucket: config.s3.bucket, Key: key }))
        .catch(() => undefined),
    );
    await Promise.allSettled(cleanup);
    uploadClient?.destroy();
    await rm(root, { recursive: true, force: true });
  }, 30_000);

  async function uploadViaPresign(
    filename: string,
    contentType: string,
    body: Buffer,
  ): Promise<string> {
    const presign = await server.inject({
      method: "POST",
      url: "/uploads/presign",
      payload: { filename, contentType },
    });
    expect(presign.statusCode).toBe(200);

    const signed = presign.json() as {
      key: string;
      url: string;
      contentType: string;
    };
    const put = await fetch(signed.url, {
      method: "PUT",
      headers: { "content-type": signed.contentType },
      body,
    });
    expect(put.ok).toBe(true);

    uploadedKeys.push(signed.key);
    return signed.key;
  }

  async function waitForJob(jobId: string): Promise<Record<string, unknown>> {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const response = await server.inject({ method: "GET", url: `/jobs/${jobId}` });
      const body = response.json() as Record<string, unknown>;
      if (body.status === "completed") return body;
      if (body.status === "failed") throw new Error(String(body.error));
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`job ${jobId} did not finish in time`);
  }

  it("uploads, converts, zips, and serves a mixed batch", async () => {
    const image = await sharp({
      create: { width: 2000, height: 1500, channels: 4, background: "#3399ff" },
    })
      .png()
      .toBuffer();

    const inputs: Array<{ filename: string; contentType: string; body: Buffer }> = [
      { filename: "photo.png", contentType: "image/png", body: image },
      {
        filename: "table.csv",
        contentType: "text/csv",
        body: Buffer.from("name,age\nAlice,30\nBob,25\n"),
      },
      {
        filename: "report.pdf",
        contentType: "application/pdf",
        body: Buffer.from(
          "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
        ),
      },
      ...(ffmpegAvailable
        ? [{ filename: "tone.wav", contentType: "audio/wav", body: createWavBuffer() }]
        : []),
    ];

    const keys: string[] = [];
    for (const input of inputs) {
      keys.push(await uploadViaPresign(input.filename, input.contentType, input.body));
    }

    const enqueue = await server.inject({
      method: "POST",
      url: "/jobs",
      payload: { keys },
    });
    expect(enqueue.statusCode).toBe(202);

    const jobId = (enqueue.json() as { jobId: string }).jobId;
    const completed = await waitForJob(jobId);
    resultKeys.push(String(completed.result));

    expect(completed.status).toBe("completed");
    expect(completed.result).toBe(`converted/${jobId}.zip`);
    expect(String(completed.downloadUrl)).toContain(`converted/${jobId}.zip`);

    const download = await fetch(String(completed.downloadUrl));
    expect(download.ok).toBe(true);

    const zipPath = path.join(root, "result.zip");
    await writeFile(zipPath, Buffer.from(await download.arrayBuffer()));

    const entries = new AdmZip(zipPath)
      .getEntries()
      .map((entry) => entry.entryName)
      .sort();

    expect(entries).toContain("001-photo.jpg");
    expect(entries).toContain("002-table.csv");
    expect(entries).toContain("003-report.pdf");
    if (ffmpegAvailable) expect(entries).toContain("004-tone.mp3");
  }, 90_000);

  it("rejects an executable disguised as an image", async () => {
    const key = await uploadViaPresign(
      "innocent.png",
      "image/png",
      Buffer.from("#!/bin/sh\necho pwned\n"),
    );

    const enqueue = await server.inject({
      method: "POST",
      url: "/jobs",
      payload: { keys: [key] },
    });
    const jobId = (enqueue.json() as { jobId: string }).jobId;

    const deadline = Date.now() + 30_000;
    let failed: Record<string, unknown> | null = null;
    while (Date.now() < deadline) {
      const response = await server.inject({ method: "GET", url: `/jobs/${jobId}` });
      const body = response.json() as Record<string, unknown>;
      if (body.status === "failed") {
        failed = body;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    expect(failed).not.toBeNull();
    expect(String(failed?.error)).toContain("Executable header");
  }, 60_000);
});
