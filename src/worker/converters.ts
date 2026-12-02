import { copyFile } from "node:fs/promises";
import path from "node:path";
import ffmpeg from "fluent-ffmpeg";
import sharp from "sharp";
import type { FileCategory } from "../security/mimeValidator.js";

export interface ConvertFileOptions {
  inputPath: string;
  outputPath: string;
  category: FileCategory;
}

const EXTENSIONS: Record<FileCategory, string> = {
  image: "jpg",
  audio: "mp3",
  csv: "csv",
  pdf: "pdf",
};

export function conversionExtension(category: FileCategory): string {
  return EXTENSIONS[category];
}

/**
 * Re-encodes images to a bounded, web-friendly JPEG.
 */
export async function convertImage(inputPath: string, outputPath: string): Promise<void> {
  await sharp(inputPath, { failOn: "error" })
    .rotate()
    .resize({ width: 1920, height: 1080, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 80 })
    .toFile(outputPath);
}

/**
 * Transcodes audio to 192 kbps MP3.
 */
export function convertAudio(inputPath: string, outputPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .noVideo()
      .audioCodec("libmp3lame")
      .audioBitrate("192k")
      .format("mp3")
      .on("end", () => resolve())
      .on("error", (error: Error) => reject(new Error(`Audio conversion failed: ${error.message}`)))
      .save(outputPath);
  });
}

/**
 * CSV and PDF inputs are validated as-is and compressed by the output zip.
 * Copying also strips any storage-path semantics from the archive name.
 */
export async function copyDocument(inputPath: string, outputPath: string): Promise<void> {
  await copyFile(inputPath, outputPath);
}

/**
 * Applies the conversion for a validated file category.
 */
export async function convertFile(options: ConvertFileOptions): Promise<void> {
  const { inputPath, outputPath, category } = options;

  switch (category) {
    case "image":
      await convertImage(inputPath, outputPath);
      return;
    case "audio":
      await convertAudio(inputPath, outputPath);
      return;
    case "csv":
    case "pdf":
      await copyDocument(inputPath, outputPath);
      return;
  }
}

export function archiveEntryName(originalName: string, category: FileCategory, index: number): string {
  const extension = conversionExtension(category);
  const base = path
    .basename(originalName, path.extname(originalName))
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._-]+/, "")
    .replace(/[._-]+$/, "")
    .slice(0, 120);

  const prefix = String(index + 1).padStart(3, "0");
  return `${prefix}-${base.length > 0 ? base : "file"}.${extension}`;
}
