import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { S3Client } from "@aws-sdk/client-s3";
import type { AppConfig } from "../shared/config.js";
import { isSafeSourceKey, isSafeTargetKey, sanitizeFilename } from "../shared/keys.js";
import type { ConversionJobData } from "../shared/queue.js";
import { downloadToFile, uploadFile } from "../shared/s3.js";
import {
  validateMimeFile,
  type ValidationResult,
} from "../security/mimeValidator.js";
import { createZip, type ZipEntry } from "./archive.js";
import { archiveEntryName, conversionExtension, convertFile } from "./converters.js";

export interface ConversionJobDependencies {
  download(key: string, destination: string): Promise<void>;
  upload(key: string, filePath: string): Promise<void>;
  validate(filePath: string): Promise<ValidationResult>;
}

const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function createJobDependencies(
  config: AppConfig,
  client: S3Client,
): ConversionJobDependencies {
  return {
    download: (key, destination) =>
      downloadToFile(client, config.s3.bucket, key, destination),
    upload: (key, filePath) =>
      uploadFile(client, config.s3.bucket, key, filePath, "application/zip"),
    validate: validateMimeFile,
  };
}

export function assertValidJobData(
  data: unknown,
  config: AppConfig,
): asserts data is ConversionJobData {
  if (typeof data !== "object" || data === null) {
    throw new Error("Invalid job payload: expected an object");
  }

  const candidate = data as Partial<ConversionJobData>;

  if (typeof candidate.jobId !== "string" || !JOB_ID_PATTERN.test(candidate.jobId)) {
    throw new Error("Invalid job payload: jobId is missing or unsafe");
  }

  if (!Array.isArray(candidate.keys) || candidate.keys.length === 0) {
    throw new Error("Invalid job payload: at least one source key is required");
  }

  if (candidate.keys.length > config.maxBatchFiles) {
    throw new Error(
      `Invalid job payload: at most ${config.maxBatchFiles} files per job`,
    );
  }

  for (const key of candidate.keys) {
    if (typeof key !== "string" || !isSafeSourceKey(key)) {
      throw new Error(`Invalid job payload: unsafe source key ${String(key)}`);
    }
  }

  if (typeof candidate.targetKey !== "string" || !isSafeTargetKey(candidate.targetKey)) {
    throw new Error("Invalid job payload: unsafe target key");
  }
}

/**
 * Downloads the batch into an isolated work directory, validates each file by
 * its magic bytes, converts what it can, zips the results, uploads the archive,
 * and always removes the work directory.
 */
export async function processConversionJob(
  data: ConversionJobData,
  config: AppConfig,
  dependencies: ConversionJobDependencies,
): Promise<string> {
  assertValidJobData(data, config);

  const tmpRoot = path.resolve(config.tmpDir);
  const workDir = path.resolve(tmpRoot, data.jobId);
  if (path.dirname(workDir) !== tmpRoot) {
    throw new Error("Invalid job payload: work directory escapes TMP_DIR");
  }

  const inputDir = path.join(workDir, "input");
  const outputDir = path.join(workDir, "output");

  await rm(workDir, { recursive: true, force: true });
  await mkdir(inputDir, { recursive: true });
  await mkdir(outputDir, { recursive: true });

  try {
    const entries: ZipEntry[] = [];

    for (const [index, key] of data.keys.entries()) {
      const originalName = path.basename(key);
      const inputPath = path.join(
        inputDir,
        `${index + 1}-${sanitizeFilename(originalName)}`,
      );

      await dependencies.download(key, inputPath);

      const validation = await dependencies.validate(inputPath);
      if (!validation.valid || validation.category === null) {
        throw new Error(
          `Validation failed for ${key}: ${validation.reason ?? "unknown reason"}`,
        );
      }

      const outputPath = path.join(
        outputDir,
        `${index + 1}.${conversionExtension(validation.category)}`,
      );
      await convertFile({
        inputPath,
        outputPath,
        category: validation.category,
      });

      entries.push({
        sourcePath: outputPath,
        name: archiveEntryName(originalName, validation.category, index),
      });
    }

    const zipPath = path.join(workDir, "output.zip");
    await createZip(entries, zipPath);
    await dependencies.upload(data.targetKey, zipPath);

    return data.targetKey;
  } finally {
    try {
      await rm(workDir, { recursive: true, force: true });
    } catch (error) {
      console.error(`Failed to clean up ${workDir}:`, error);
    }
  }
}
