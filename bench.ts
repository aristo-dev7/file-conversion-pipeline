import "dotenv/config";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import sharp from "sharp";
import {
  buildServer,
  createApiDependencies,
} from "./src/api/server.js";
import { loadConfig } from "./src/shared/config.js";
import { createS3Client, uploadFile } from "./src/shared/s3.js";

const JOB_COUNT = Number(process.env.BENCH_JOBS ?? 20);
const POLL_INTERVAL_MS = Number(process.env.BENCH_POLL_MS ?? 500);
const TIMEOUT_MS = Number(process.env.BENCH_TIMEOUT_MS ?? 180_000);

const ffmpegAvailable =
  spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

type FixtureKind = "image" | "audio" | "csv" | "pdf";

interface Fixture {
  kind: FixtureKind;
  filename: string;
  contentType: string;
  buffer: Buffer;
}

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

async function buildFixtures(): Promise<Fixture[]> {
  const fixtures: Fixture[] = [
    {
      kind: "image",
      filename: "bench.png",
      contentType: "image/png",
      buffer: await sharp({
        create: { width: 1600, height: 1200, channels: 3, background: "#3355aa" },
      })
        .png()
        .toBuffer(),
    },
    {
      kind: "csv",
      filename: "bench.csv",
      contentType: "text/csv",
      buffer: Buffer.from(
        ["name,age,city", ...Array.from({ length: 500 }, (_v, i) => `user${i},${20 + (i % 50)},city${i % 20}`)].join("\n"),
      ),
    },
    {
      kind: "pdf",
      filename: "bench.pdf",
      contentType: "application/pdf",
      buffer: Buffer.from(
        "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
      ),
    },
  ];

  if (ffmpegAvailable) {
    fixtures.push({
      kind: "audio",
      filename: "bench.wav",
      contentType: "audio/wav",
      buffer: createWavBuffer(0.5),
    });
  }

  return fixtures;
}

function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1);
  return sorted[index] ?? 0;
}

async function main(): Promise<void> {
  if (!Number.isInteger(JOB_COUNT) || JOB_COUNT < 1) {
    throw new Error("BENCH_JOBS must be a positive integer");
  }

  const config = loadConfig();
  const workingDir = await mkdtemp(path.join(tmpdir(), "fcp-bench-"));
  const uploadClient = createS3Client(config.s3);
  const api = await createApiDependencies(config);
  const server = buildServer(api, { logger: false });
  const fixtures = await buildFixtures();
  const uploadedKeys: string[] = [];
  const resultKeys: string[] = [];

  console.info(
    `[bench] ${JOB_COUNT} jobs, ${fixtures.length} fixture types, bucket=${config.s3.bucket}`,
  );
  console.info("[bench] make sure `npm run start:worker` is running");

  try {
    const fixturePaths = new Map<FixtureKind, string>();
    for (const fixture of fixtures) {
      const fixturePath = path.join(workingDir, fixture.filename);
      await writeFile(fixturePath, fixture.buffer);
      fixturePaths.set(fixture.kind, fixturePath);
    }

    const jobs: Array<{ key: string; startedAt: number; jobId?: string; targetKey?: string }> = [];
    for (let index = 0; index < JOB_COUNT; index += 1) {
      const fixture = fixtures[index % fixtures.length]!;
      const key = `uploads/bench-${randomUUID()}-${fixture.filename}`;
      await uploadFile(
        uploadClient,
        config.s3.bucket,
        key,
        fixturePaths.get(fixture.kind)!,
        fixture.contentType,
      );
      uploadedKeys.push(key);
      jobs.push({ key, startedAt: 0 });
    }

    const enqueueStart = Date.now();
    await Promise.all(
      jobs.map(async (job) => {
        job.startedAt = Date.now();
        const response = await server.inject({
          method: "POST",
          url: "/jobs",
          payload: { keys: [job.key] },
        });
        if (response.statusCode !== 202) {
          throw new Error(`enqueue failed (${response.statusCode}): ${response.body}`);
        }
        const body = response.json() as { jobId: string; targetKey: string };
        job.jobId = body.jobId;
        job.targetKey = body.targetKey;
        resultKeys.push(body.targetKey);
      }),
    );
    const enqueueDuration = Date.now() - enqueueStart;

    const pending = new Set(jobs.map((job) => job.jobId!));
    const byId = new Map(jobs.map((job) => [job.jobId!, job]));
    const latencies: number[] = [];
    let failures = 0;

    const deadline = Date.now() + TIMEOUT_MS;
    while (pending.size > 0 && Date.now() < deadline) {
      await Promise.all(
        [...pending].map(async (jobId) => {
          const response = await server.inject({
            method: "GET",
            url: `/jobs/${jobId}`,
          });
          const body = response.json() as { status?: string; error?: string };
          if (body.status === "completed" || body.status === "failed") {
            pending.delete(jobId);
            const job = byId.get(jobId);
            if (job) latencies.push(Date.now() - job.startedAt);
            if (body.status === "failed") {
              failures += 1;
              console.error(`[bench] job ${jobId} failed: ${body.error}`);
            }
          }
        }),
      );
      if (pending.size > 0) {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      }
    }

    const completed = latencies.length;
    const sorted = [...latencies].sort((a, b) => a - b);
    const average = completed > 0 ? latencies.reduce((sum, value) => sum + value, 0) / completed : 0;
    const elapsedSeconds = (Date.now() - enqueueStart) / 1000;

    console.info(`\n[bench] results (${JOB_COUNT} jobs)`);
    console.info(`  enqueue throughput : ${(JOB_COUNT / (enqueueDuration / 1000)).toFixed(2)} jobs/sec`);
    console.info(`  pipeline throughput: ${(completed / elapsedSeconds).toFixed(2)} jobs/sec`);
    console.info(`  completed          : ${completed}`);
    console.info(`  failed             : ${failures}`);
    console.info(`  timed out          : ${pending.size}`);
    console.info(`  avg latency        : ${average.toFixed(0)} ms`);
    console.info(`  p50 latency        : ${percentile(sorted, 0.5).toFixed(0)} ms`);
    console.info(`  p95 latency        : ${percentile(sorted, 0.95).toFixed(0)} ms`);

    if (pending.size > 0) {
      throw new Error(
        `${pending.size} job(s) did not finish within ${TIMEOUT_MS} ms; is the worker running?`,
      );
    }
    if (failures > 0) process.exitCode = 1;
  } finally {
    await server.close();

    await Promise.allSettled(
      [...uploadedKeys, ...resultKeys].map((key) =>
        uploadClient
          .send(new DeleteObjectCommand({ Bucket: config.s3.bucket, Key: key }))
          .catch(() => undefined),
      ),
    );

    uploadClient.destroy();
    await rm(workingDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error("[bench] failed:", error);
  process.exitCode = 1;
});
