import { Queue, type JobsOptions } from "bullmq";
import type { AppConfig } from "./config.js";

export const CONVERSION_QUEUE_NAME = "conversion";

export interface ConversionJobData {
  jobId: string;
  keys: string[];
  targetKey: string;
}

export interface RedisConnectionOptions {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db?: number;
  tls?: Record<string, never>;
  maxRetriesPerRequest: null;
  enableReadyCheck: boolean;
}

/**
 * Parses a redis:// or rediss:// URL into BullMQ/ioredis connection options.
 * `maxRetriesPerRequest: null` is required by BullMQ workers.
 */
export function redisConnectionOptions(redisUrl: string): RedisConnectionOptions {
  const url = new URL(redisUrl);

  const dbSegment = url.pathname.replace(/^\//, "");
  const db = dbSegment === "" ? undefined : Number(dbSegment);
  if (db !== undefined && (!Number.isInteger(db) || db < 0)) {
    throw new Error(`Invalid Redis database in REDIS_URL: ${url.pathname}`);
  }

  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 6379,
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    db,
    tls: url.protocol === "rediss:" ? {} : undefined,
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  };
}

const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: 1,
  removeOnComplete: { age: 24 * 60 * 60, count: 1000 },
  removeOnFail: { age: 7 * 24 * 60 * 60, count: 1000 },
};

export function createConversionQueue(config: AppConfig): Queue<ConversionJobData> {
  return new Queue<ConversionJobData>(CONVERSION_QUEUE_NAME, {
    connection: redisConnectionOptions(config.redisUrl),
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
}
