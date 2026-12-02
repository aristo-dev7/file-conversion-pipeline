export interface S3Config {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  region: string;
  forcePathStyle: boolean;
}

export interface AppConfig {
  port: number;
  s3: S3Config;
  redisUrl: string;
  workerConcurrency: number;
  tmpDir: string;
  maxBatchFiles: number;
  presignExpiresSeconds: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(`Invalid configuration: ${message}`);
    this.name = "ConfigError";
  }
}

function readInt(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;

  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function readBoolean(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;

  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new ConfigError(`${key} must be a boolean`);
}

function readUrl(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const raw = env[key]?.trim() || fallback;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("unsupported protocol");
    }
    return raw.replace(/\/+$/, "");
  } catch {
    throw new ConfigError(`${key} must be a valid http(s) URL`);
  }
}

function readRedisUrl(env: NodeJS.ProcessEnv): string {
  const raw = env.REDIS_URL?.trim() || "redis://localhost:6379";
  try {
    const url = new URL(raw);
    if (url.protocol !== "redis:" && url.protocol !== "rediss:") {
      throw new Error("unsupported protocol");
    }
    return raw;
  } catch {
    throw new ConfigError("REDIS_URL must be a redis:// or rediss:// URL");
  }
}

function readBucket(env: NodeJS.ProcessEnv): string {
  const bucket = env.MINIO_BUCKET?.trim() || "conversions";
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new ConfigError("MINIO_BUCKET must be a valid S3 bucket name (3-63 chars)");
  }
  return bucket;
}

/**
 * Builds and validates configuration from environment variables.
 * Pure function so tests can pass a synthetic environment.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    port: readInt(env, "PORT", 3000, 1, 65535),
    s3: {
      endpoint: readUrl(env, "MINIO_ENDPOINT", "http://localhost:9000"),
      accessKey: env.MINIO_ACCESS_KEY?.trim() || "minioadmin",
      secretKey: env.MINIO_SECRET_KEY?.trim() || "minioadmin",
      bucket: readBucket(env),
      region: env.MINIO_REGION?.trim() || "us-east-1",
      forcePathStyle: readBoolean(env, "MINIO_FORCE_PATH_STYLE", true),
    },
    redisUrl: readRedisUrl(env),
    workerConcurrency: readInt(env, "WORKER_CONCURRENCY", 4, 1, 64),
    tmpDir: env.TMP_DIR?.trim() || "/tmp",
    maxBatchFiles: readInt(env, "MAX_BATCH_FILES", 50, 1, 1000),
    presignExpiresSeconds: readInt(env, "PRESIGN_EXPIRES_SECONDS", 3600, 60, 604_800),
  };
}
