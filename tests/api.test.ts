import { describe, expect, it, vi } from "vitest";
import {
  buildServer,
  type ApiDependencies,
  type ConversionQueueLike,
  type QueueJobLike,
} from "../src/api/server.js";
import { loadConfig } from "../src/shared/config.js";
import type { ConversionJobData } from "../src/shared/queue.js";
import type { JobsOptions } from "bullmq";

class FakeJob implements QueueJobLike {
  constructor(
    public data: ConversionJobData | undefined,
    private state: string,
    public returnvalue?: unknown,
    public failedReason?: string,
  ) {}

  async getState(): Promise<string> {
    return this.state;
  }
}

class FakeQueue implements ConversionQueueLike {
  readonly jobs = new Map<string, FakeJob>();
  readonly added: Array<{
    name: string;
    data: ConversionJobData;
    options?: Partial<JobsOptions>;
  }> = [];
  failAdd = false;

  async add(
    name: string,
    data: ConversionJobData,
    options?: Partial<JobsOptions>,
  ): Promise<QueueJobLike> {
    if (this.failAdd) throw new Error("redis down");
    const job = new FakeJob(data, "waiting");
    this.jobs.set(String(options?.jobId), job);
    this.added.push({ name, data, options });
    return job;
  }

  async getJob(jobId: string): Promise<QueueJobLike | null> {
    return this.jobs.get(jobId) ?? null;
  }
}

function createDependencies(queue: ConversionQueueLike = new FakeQueue()) {
  const close = vi.fn(async () => undefined);
  const dependencies: ApiDependencies = {
    config: loadConfig({ MAX_BATCH_FILES: "3", PRESIGN_EXPIRES_SECONDS: "120" }),
    queue,
    presignPut: async (key, contentType) => `https://s3/put/${key}?type=${contentType}`,
    presignGet: async (key) => `https://s3/get/${key}`,
    close,
  };
  return { dependencies, close };
}

describe("API", () => {
  it("reports health", async () => {
    const { dependencies } = createDependencies();
    const server = buildServer(dependencies, { logger: false });

    const response = await server.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
    await server.close();
  });

  describe("POST /uploads/presign", () => {
    it("returns a safe key and presigned URL", async () => {
      const { dependencies } = createDependencies();
      const server = buildServer(dependencies, { logger: false });

      const response = await server.inject({
        method: "POST",
        url: "/uploads/presign",
        payload: { filename: "../../etc/My Photo.PNG", contentType: "IMAGE/PNG" },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.key).toMatch(/^uploads\/[0-9a-f-]{36}\/My_Photo\.PNG$/);
      expect(body.url).toContain(body.key);
      expect(body.contentType).toBe("image/png");
      expect(body.expiresIn).toBe(120);
      await server.close();
    });

    it.each([
      [{}, "filename is required"],
      [{ filename: "a.png" }, "contentType"],
      [{ filename: "a.png", contentType: "application/zip" }, "contentType"],
      [{ filename: "x".repeat(256), contentType: "image/png" }, "255"],
    ])("rejects invalid payload %o", async (payload, message) => {
      const { dependencies } = createDependencies();
      const server = buildServer(dependencies, { logger: false });

      const response = await server.inject({
        method: "POST",
        url: "/uploads/presign",
        payload,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error).toContain(message);
      await server.close();
    });
  });

  describe("POST /jobs", () => {
    it("enqueues a deduplicated batch", async () => {
      const queue = new FakeQueue();
      const { dependencies } = createDependencies(queue);
      const server = buildServer(dependencies, { logger: false });

      const response = await server.inject({
        method: "POST",
        url: "/jobs",
        payload: {
          keys: ["uploads/a.png", "uploads/b.png", "uploads/a.png"],
        },
      });

      expect(response.statusCode).toBe(202);
      const body = response.json();
      expect(body.jobId).toMatch(/^[0-9a-f-]{36}$/);
      expect(body.status).toBe("queued");
      expect(body.targetKey).toBe(`converted/${body.jobId}.zip`);

      expect(queue.added).toHaveLength(1);
      expect(queue.added[0]?.name).toBe("conversion");
      expect(queue.added[0]?.data.keys).toEqual(["uploads/a.png", "uploads/b.png"]);
      expect(queue.added[0]?.options).toEqual({ jobId: body.jobId });
      await server.close();
    });

    it("accepts a single key", async () => {
      const queue = new FakeQueue();
      const { dependencies } = createDependencies(queue);
      const server = buildServer(dependencies, { logger: false });

      const response = await server.inject({
        method: "POST",
        url: "/jobs",
        payload: { key: "uploads/a.png" },
      });

      expect(response.statusCode).toBe(202);
      expect(queue.added[0]?.data.keys).toEqual(["uploads/a.png"]);
      await server.close();
    });

    it.each([
      [{}, "non-empty"],
      [{ keys: [] }, "non-empty"],
      [{ keys: ["not-namespaced.png"] }, "Invalid source key"],
      [{ keys: ["uploads/../etc/passwd"] }, "Invalid source key"],
      [{ keys: ["uploads/a.png", "uploads/b.png", "uploads/c.png", "uploads/d.png"] }, "At most 3"],
    ])("rejects invalid payload %o", async (payload, message) => {
      const queue = new FakeQueue();
      const { dependencies } = createDependencies(queue);
      const server = buildServer(dependencies, { logger: false });

      const response = await server.inject({ method: "POST", url: "/jobs", payload });

      expect(response.statusCode).toBe(400);
      expect(response.json().error).toContain(message);
      expect(queue.added).toHaveLength(0);
      await server.close();
    });

    it("returns 503 when the queue is unavailable", async () => {
      const queue = new FakeQueue();
      queue.failAdd = true;
      const { dependencies } = createDependencies(queue);
      const server = buildServer(dependencies, { logger: false });

      const response = await server.inject({
        method: "POST",
        url: "/jobs",
        payload: { keys: ["uploads/a.png"] },
      });

      expect(response.statusCode).toBe(503);
      expect(response.json().error).toContain("unavailable");
      await server.close();
    });
  });

  describe("GET /jobs/:id", () => {
    it("returns status while queued", async () => {
      const queue = new FakeQueue();
      queue.jobs.set(
        "job-1",
        new FakeJob(
          { jobId: "job-1", keys: ["uploads/a.png"], targetKey: "converted/job-1.zip" },
          "waiting",
        ),
      );
      const { dependencies } = createDependencies(queue);
      const server = buildServer(dependencies, { logger: false });

      const response = await server.inject({ method: "GET", url: "/jobs/job-1" });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ jobId: "job-1", status: "waiting" });
      await server.close();
    });

    it("adds a download URL for completed jobs", async () => {
      const queue = new FakeQueue();
      queue.jobs.set(
        "job-2",
        new FakeJob(
          { jobId: "job-2", keys: ["uploads/a.png"], targetKey: "converted/job-2.zip" },
          "completed",
          "converted/job-2.zip",
        ),
      );
      const { dependencies } = createDependencies(queue);
      const server = buildServer(dependencies, { logger: false });

      const response = await server.inject({ method: "GET", url: "/jobs/job-2" });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        jobId: "job-2",
        status: "completed",
        result: "converted/job-2.zip",
        downloadUrl: "https://s3/get/converted/job-2.zip",
      });
      await server.close();
    });

    it("exposes the failure reason", async () => {
      const queue = new FakeQueue();
      queue.jobs.set(
        "job-3",
        new FakeJob(undefined, "failed", undefined, "MIME validation failed"),
      );
      const { dependencies } = createDependencies(queue);
      const server = buildServer(dependencies, { logger: false });

      const response = await server.inject({ method: "GET", url: "/jobs/job-3" });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        jobId: "job-3",
        status: "failed",
        error: "MIME validation failed",
      });
      await server.close();
    });

    it("returns 404 for unknown jobs and 400 for malformed ids", async () => {
      const { dependencies } = createDependencies();
      const server = buildServer(dependencies, { logger: false });

      const missing = await server.inject({ method: "GET", url: "/jobs/missing" });
      expect(missing.statusCode).toBe(404);

      const malformed = await server.inject({
        method: "GET",
        url: "/jobs/bad%20id",
      });
      expect(malformed.statusCode).toBe(400);
      await server.close();
    });
  });

  it("closes injected dependencies on shutdown", async () => {
    const { dependencies, close } = createDependencies();
    const server = buildServer(dependencies, { logger: false });

    await server.close();

    expect(close).toHaveBeenCalledOnce();
  });
});
