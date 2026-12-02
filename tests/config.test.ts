import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/shared/config.js";

describe("loadConfig", () => {
  it("provides safe defaults", () => {
    const config = loadConfig({});

    expect(config.port).toBe(3000);
    expect(config.s3.endpoint).toBe("http://localhost:9000");
    expect(config.s3.bucket).toBe("conversions");
    expect(config.s3.region).toBe("us-east-1");
    expect(config.s3.forcePathStyle).toBe(true);
    expect(config.redisUrl).toBe("redis://localhost:6379");
    expect(config.workerConcurrency).toBe(4);
    expect(config.tmpDir).toBe("/tmp");
    expect(config.maxBatchFiles).toBe(50);
    expect(config.presignExpiresSeconds).toBe(3600);
  });

  it("reads overrides and strips trailing slashes from the endpoint", () => {
    const config = loadConfig({
      PORT: "8080",
      MINIO_ENDPOINT: "https://s3.example.com///",
      MINIO_ACCESS_KEY: "key",
      MINIO_SECRET_KEY: "secret",
      MINIO_BUCKET: "my-bucket",
      MINIO_REGION: "eu-west-1",
      MINIO_FORCE_PATH_STYLE: "false",
      REDIS_URL: "redis://:pass@redis:6380/2",
      WORKER_CONCURRENCY: "8",
      TMP_DIR: "/var/tmp/jobs",
      MAX_BATCH_FILES: "10",
      PRESIGN_EXPIRES_SECONDS: "600",
    });

    expect(config.port).toBe(8080);
    expect(config.s3.endpoint).toBe("https://s3.example.com");
    expect(config.s3.accessKey).toBe("key");
    expect(config.s3.bucket).toBe("my-bucket");
    expect(config.s3.region).toBe("eu-west-1");
    expect(config.s3.forcePathStyle).toBe(false);
    expect(config.redisUrl).toBe("redis://:pass@redis:6380/2");
    expect(config.workerConcurrency).toBe(8);
    expect(config.tmpDir).toBe("/var/tmp/jobs");
    expect(config.maxBatchFiles).toBe(10);
    expect(config.presignExpiresSeconds).toBe(600);
  });

  it.each([
    [{ PORT: "0" }, "PORT"],
    [{ PORT: "not-a-number" }, "PORT"],
    [{ WORKER_CONCURRENCY: "100" }, "WORKER_CONCURRENCY"],
    [{ MAX_BATCH_FILES: "-1" }, "MAX_BATCH_FILES"],
    [{ MINIO_ENDPOINT: "ftp://example.com" }, "MINIO_ENDPOINT"],
    [{ MINIO_BUCKET: "Bad Bucket" }, "MINIO_BUCKET"],
    [{ MINIO_FORCE_PATH_STYLE: "maybe" }, "MINIO_FORCE_PATH_STYLE"],
    [{ REDIS_URL: "http://localhost:6379" }, "REDIS_URL"],
  ])("rejects invalid env %o", (env, key) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(key);
  });
});
