import "dotenv/config";
import type { S3Client } from "@aws-sdk/client-s3";
import { Worker } from "bullmq";
import { loadConfig, type AppConfig } from "../shared/config.js";
import { isMainModule } from "../shared/main.js";
import {
  CONVERSION_QUEUE_NAME,
  redisConnectionOptions,
  type ConversionJobData,
} from "../shared/queue.js";
import { createS3Client, ensureBucket } from "../shared/s3.js";
import {
  createJobDependencies,
  processConversionJob,
} from "./processJob.js";

export function createConversionWorker(
  config: AppConfig,
  client: S3Client,
): Worker<ConversionJobData> {
  const dependencies = createJobDependencies(config, client);

  return new Worker<ConversionJobData>(
    CONVERSION_QUEUE_NAME,
    async (job) => processConversionJob(job.data, config, dependencies),
    {
      connection: redisConnectionOptions(config.redisUrl),
      concurrency: config.workerConcurrency,
    },
  );
}

export async function startWorker(config: AppConfig = loadConfig()): Promise<Worker<ConversionJobData>> {
  const client = createS3Client(config.s3);
  await ensureBucket(client, config.s3.bucket);

  const worker = createConversionWorker(config, client);

  worker.on("completed", (job) => {
    console.info(`[worker] completed job ${job.id} -> ${String(job.returnvalue)}`);
  });
  worker.on("failed", (job, error) => {
    console.error(`[worker] job ${job?.id ?? "unknown"} failed:`, error.message);
  });
  worker.on("error", (error) => {
    console.error("[worker] worker error:", error);
  });

  console.info(
    `[worker] listening on "${CONVERSION_QUEUE_NAME}" (concurrency=${config.workerConcurrency}, bucket=${config.s3.bucket})`,
  );
  return worker;
}

if (isMainModule(import.meta.url)) {
  startWorker()
    .then((worker) => {
      const shutdown = async (signal: string): Promise<void> => {
        console.info(`[worker] received ${signal}, shutting down`);
        await worker.close();
        process.exit(0);
      };

      process.once("SIGINT", () => void shutdown("SIGINT"));
      process.once("SIGTERM", () => void shutdown("SIGTERM"));
    })
    .catch((error: unknown) => {
      console.error("[worker] failed to start:", error);
      process.exit(1);
    });
}
