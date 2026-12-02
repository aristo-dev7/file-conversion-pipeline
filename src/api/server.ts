import "dotenv/config";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import Fastify from "fastify";
import type { JobsOptions } from "bullmq";
import { loadConfig, type AppConfig } from "../shared/config.js";
import { isMainModule } from "../shared/main.js";
import {
  buildSourceKey,
  isSafeSourceKey,
  isSafeTargetKey,
} from "../shared/keys.js";
import {
  CONVERSION_QUEUE_NAME,
  createConversionQueue,
  type ConversionJobData,
} from "../shared/queue.js";
import {
  ensureBucket,
  presignedGet,
  presignedPut,
  createS3Client,
} from "../shared/s3.js";
import {
  isAllowedUploadMime,
  normalizeMimeType,
} from "../security/mimeValidator.js";

export interface QueueJobLike {
  id?: string | null;
  data?: ConversionJobData;
  returnvalue?: unknown;
  failedReason?: string;
  getState(): Promise<string>;
}

export interface ConversionQueueLike {
  add(
    name: string,
    data: ConversionJobData,
    options?: Partial<JobsOptions>,
  ): Promise<QueueJobLike>;
  getJob(jobId: string): Promise<QueueJobLike | null | undefined>;
  close?(): Promise<void>;
}

export interface ApiDependencies {
  config: AppConfig;
  queue: ConversionQueueLike;
  presignPut(key: string, contentType: string): Promise<string>;
  presignGet(key: string): Promise<string>;
  close?(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function badRequest(reply: FastifyReply, error: string) {
  return reply.code(400).send({ error });
}

const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Creates real dependencies, ensuring the bucket exists before the API starts.
 */
export async function createApiDependencies(
  config: AppConfig = loadConfig(),
): Promise<ApiDependencies> {
  const client = createS3Client(config.s3);
  await ensureBucket(client, config.s3.bucket);
  const queue = createConversionQueue(config);

  return {
    config,
    queue,
    presignPut: (key, contentType) =>
      presignedPut(
        client,
        config.s3.bucket,
        key,
        contentType,
        config.presignExpiresSeconds,
      ),
    presignGet: (key) =>
      presignedGet(client, config.s3.bucket, key, config.presignExpiresSeconds),
    close: async () => {
      await queue.close();
      client.destroy();
    },
  };
}

export interface BuildServerOptions {
  logger?: boolean;
}

/**
 * Builds the Fastify app. All I/O dependencies are injected so routes can be
 * exercised without Redis or S3.
 */
export function buildServer(
  dependencies: ApiDependencies,
  options: BuildServerOptions = {},
): FastifyInstance {
  const { config, queue } = dependencies;
  const fastify = Fastify({
    logger: options.logger ?? true,
    bodyLimit: 64 * 1024,
  });

  fastify.get("/health", async () => ({ status: "ok" }));

  fastify.post("/uploads/presign", async (request, reply) => {
    if (!isRecord(request.body)) {
      return badRequest(reply, "Expected a JSON body");
    }

    const { filename, contentType } = request.body;
    if (typeof filename !== "string" || filename.trim().length === 0) {
      return badRequest(reply, "filename is required");
    }
    if (filename.length > 255) {
      return badRequest(reply, "filename must be 255 characters or fewer");
    }
    if (typeof contentType !== "string" || !isAllowedUploadMime(contentType)) {
      return badRequest(reply, "contentType is not an allowed file type");
    }

    const normalizedContentType = normalizeMimeType(contentType);
    const key = buildSourceKey(filename);
    const url = await dependencies.presignPut(key, normalizedContentType);

    return reply.send({
      key,
      url,
      contentType: normalizedContentType,
      expiresIn: config.presignExpiresSeconds,
    });
  });

  fastify.post("/jobs", async (request, reply) => {
    if (!isRecord(request.body)) {
      return badRequest(reply, "Expected a JSON body");
    }

    const { keys, key } = request.body;
    const requestedKeys = Array.isArray(keys) ? keys : typeof key === "string" ? [key] : null;

    if (requestedKeys === null || requestedKeys.length === 0) {
      return badRequest(reply, "keys must be a non-empty array");
    }
    if (requestedKeys.length > config.maxBatchFiles) {
      return badRequest(
        reply,
        `At most ${config.maxBatchFiles} files can be submitted per job`,
      );
    }

    const uniqueKeys: string[] = [];
    for (const sourceKey of requestedKeys) {
      if (typeof sourceKey !== "string" || !isSafeSourceKey(sourceKey)) {
        return badRequest(reply, `Invalid source key: ${String(sourceKey)}`);
      }
      if (!uniqueKeys.includes(sourceKey)) uniqueKeys.push(sourceKey);
    }

    const jobId = randomUUID();
    const targetKey = `converted/${jobId}.zip`;
    if (!isSafeTargetKey(targetKey)) {
      throw new Error("Generated target key failed validation");
    }

    try {
      await queue.add(
        CONVERSION_QUEUE_NAME,
        { jobId, keys: uniqueKeys, targetKey },
        { jobId },
      );
    } catch (error) {
      request.log.error({ err: error }, "failed to enqueue conversion job");
      return reply.code(503).send({ error: "Conversion queue is unavailable" });
    }

    return reply.code(202).send({ jobId, status: "queued", targetKey });
  });

  fastify.get("/jobs/:id", async (request, reply) => {
    const { id } = request.params as { id?: string };
    if (typeof id !== "string" || !JOB_ID_PATTERN.test(id)) {
      return badRequest(reply, "Invalid job id");
    }

    const job = await queue.getJob(id);
    if (!job) {
      return reply.code(404).send({ error: "Job not found" });
    }

    const status = await job.getState();
    const response: Record<string, unknown> = { jobId: id, status };

    if (status === "completed") {
      const result =
        typeof job.returnvalue === "string"
          ? job.returnvalue
          : job.data?.targetKey;

      if (result && isSafeTargetKey(result)) {
        response.result = result;
        response.downloadUrl = await dependencies.presignGet(result);
      }
    } else if (status === "failed" && job.failedReason) {
      response.error = job.failedReason;
    }

    return reply.send(response);
  });

  fastify.setErrorHandler((error, request, reply) => {
    request.log.error({ err: error }, "unhandled request error");
    const known = error as { statusCode?: unknown; message?: unknown };
    const statusCode =
      typeof known.statusCode === "number" && known.statusCode >= 400
        ? known.statusCode
        : 500;
    const message =
      typeof known.message === "string" && statusCode < 500
        ? known.message
        : "Internal server error";
    return reply.code(statusCode).send({ error: message });
  });

  fastify.addHook("onClose", async () => {
    await dependencies.close?.();
  });

  return fastify;
}

export async function startApi(
  config: AppConfig = loadConfig(),
): Promise<FastifyInstance> {
  const dependencies = await createApiDependencies(config);
  const server = buildServer(dependencies);

  try {
    await server.listen({ port: config.port, host: "0.0.0.0" });
  } catch (error) {
    await server.close().catch(() => undefined);
    throw error;
  }
  return server;
}

if (isMainModule(import.meta.url)) {
  startApi()
    .then((server) => {
      const shutdown = async (signal: string): Promise<void> => {
        console.info(`[api] received ${signal}, shutting down`);
        await server.close();
        process.exit(0);
      };

      process.once("SIGINT", () => void shutdown("SIGINT"));
      process.once("SIGTERM", () => void shutdown("SIGTERM"));
    })
    .catch((error: unknown) => {
      console.error("[api] failed to start:", error);
      process.exit(1);
    });
}
