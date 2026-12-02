import { isUtf8 } from "node:buffer";
import { open } from "node:fs/promises";
import { fileTypeFromBuffer } from "file-type";

export const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;
export const ALLOWED_AUDIO_TYPES = ["audio/mpeg", "audio/wav", "audio/ogg"] as const;
export const ALLOWED_DOCUMENT_TYPES = ["application/pdf", "text/csv"] as const;

export const ALLOWED_MIME_TYPES: readonly string[] = [
  ...ALLOWED_IMAGE_TYPES,
  ...ALLOWED_AUDIO_TYPES,
  ...ALLOWED_DOCUMENT_TYPES,
];

/**
 * Magic-byte prefixes that must never be accepted, regardless of extension or
 * client-supplied content type.
 */
export const EXECUTABLE_HEADERS = [
  "2321", // #! (shebang)
  "4d5a", // MZ (DOS/PE executable)
  "7f454c46", // \x7fELF
  "cafebabe", // Java class / Mach-O fat binary
  "cffaedfe", // Mach-O 64-bit
  "cefaedfe", // Mach-O 32-bit
  "feedface", // Mach-O 32-bit (big endian)
  "feedfacf", // Mach-O 64-bit (big endian)
] as const;

const EXECUTABLE_LABELS: Record<string, string> = {
  "2321": "shebang",
  "4d5a": "PE/DOS executable",
  "7f454c46": "ELF executable",
  cafebabe: "Java class or Mach-O fat binary",
  cffaedfe: "Mach-O executable",
  "cefaedfe": "Mach-O executable",
  feedface: "Mach-O executable",
  feedfacf: "Mach-O executable",
};

export type FileCategory = "image" | "audio" | "pdf" | "csv";

export interface ValidationResult {
  valid: boolean;
  mimeType: string | null;
  category: FileCategory | null;
  reason?: string;
}

const MIME_ALIASES: Record<string, string> = {
  "audio/x-wav": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/mp3": "audio/mpeg",
  "image/jpg": "image/jpeg",
  "application/x-pdf": "application/pdf",
};

export function normalizeMimeType(mimeType: string): string {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_ALIASES[normalized] ?? normalized;
}

export function isAllowedUploadMime(mimeType: string): boolean {
  return ALLOWED_MIME_TYPES.includes(normalizeMimeType(mimeType));
}

export function categoryForMime(mimeType: string): FileCategory | null {
  const normalized = normalizeMimeType(mimeType);
  if (ALLOWED_IMAGE_TYPES.includes(normalized as (typeof ALLOWED_IMAGE_TYPES)[number])) {
    return "image";
  }
  if (ALLOWED_AUDIO_TYPES.includes(normalized as (typeof ALLOWED_AUDIO_TYPES)[number])) {
    return "audio";
  }
  if (normalized === "application/pdf") return "pdf";
  if (normalized === "text/csv") return "csv";
  return null;
}

function detectExecutable(buffer: Buffer): { hex: string; label: string } | null {
  const prefix = buffer.subarray(0, 8).toString("hex");
  for (const header of EXECUTABLE_HEADERS) {
    if (prefix.startsWith(header)) {
      return { hex: header, label: EXECUTABLE_LABELS[header] ?? "executable" };
    }
  }
  return null;
}

function countDelimiter(line: string, delimiter: string): number {
  let count = 0;
  let quoted = false;

  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') {
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted && char === delimiter) {
      count += 1;
    }
  }

  return count;
}

/**
 * Conservative CSV shape check: valid UTF-8, no NUL/control bytes, a header row
 * with a delimiter, and a consistent column count across the sampled rows.
 */
function completeUtf8Prefix(buffer: Buffer, truncated: boolean): Buffer | null {
  if (isUtf8(buffer)) return buffer;
  if (!truncated) return null;

  // A sampled read may cut a multibyte sequence; try dropping up to 3 bytes.
  for (let trim = 1; trim <= 3 && trim < buffer.length; trim += 1) {
    const candidate = buffer.subarray(0, buffer.length - trim);
    if (isUtf8(candidate)) return candidate;
  }
  return null;
}

function looksLikeCsv(buffer: Buffer, truncated: boolean): boolean {
  const utf8Prefix = completeUtf8Prefix(buffer, truncated);
  if (!utf8Prefix) return false;

  const text = utf8Prefix.toString("utf8").replace(/^\uFEFF/, "");
  if (text.trim() === "") return false;

  // Reject binary/control characters other than tab, CR and LF.
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) return false;

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  // A sampled read can end mid-row; ignore the incomplete trailing row.
  if (truncated) lines.pop();
  if (lines.length === 0) return false;

  const [header] = lines;
  if (!header) return false;

  const delimiter = [",", ";", "\t"].find((candidate) => countDelimiter(header, candidate) > 0);
  if (!delimiter) return false;

  const expectedColumns = countDelimiter(header, delimiter);
  return lines.every((line) => countDelimiter(line, delimiter) === expectedColumns);
}

function invalid(reason: string): ValidationResult {
  return { valid: false, mimeType: null, category: null, reason };
}

export interface ValidateOptions {
  /** True when the buffer is only the head of a larger file. */
  truncated?: boolean;
}

/**
 * Validates a buffer using magic bytes (file-type) plus a safe text/CSV check.
 * Executable signatures are rejected before content-type detection.
 */
export async function validateMime(
  buffer: Buffer,
  options: ValidateOptions = {},
): Promise<ValidationResult> {
  if (buffer.length === 0) return invalid("File is empty");

  const executable = detectExecutable(buffer);
  if (executable) {
    return invalid(`Executable header detected: ${executable.label} (${executable.hex})`);
  }

  const detected = await fileTypeFromBuffer(buffer);
  if (detected) {
    const mimeType = normalizeMimeType(detected.mime);
    const category = categoryForMime(mimeType);
    if (!category) {
      return invalid(`MIME type not allowed: ${mimeType}`);
    }
    return { valid: true, mimeType, category };
  }

  if (looksLikeCsv(buffer, options.truncated ?? false)) {
    return { valid: true, mimeType: "text/csv", category: "csv" };
  }

  return invalid("Unable to detect an allowed MIME type from file contents");
}

const VALIDATION_SAMPLE_BYTES = 64 * 1024;

/**
 * Reads only the head of a file for validation, so large uploads never have to
 * be buffered in full.
 */
export async function validateMimeFile(filePath: string): Promise<ValidationResult> {
  const handle = await open(filePath, "r");
  try {
    const { size } = await handle.stat();
    const sampleSize = Math.min(VALIDATION_SAMPLE_BYTES, size);
    const buffer = Buffer.alloc(sampleSize);
    const { bytesRead } = await handle.read(buffer, 0, sampleSize, 0);
    return await validateMime(buffer.subarray(0, bytesRead), {
      truncated: size > bytesRead,
    });
  } finally {
    await handle.close();
  }
}
