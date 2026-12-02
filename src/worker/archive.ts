import { createWriteStream } from "node:fs";
import { finished } from "node:stream/promises";
import archiver from "archiver";

export interface ZipEntry {
  sourcePath: string;
  name: string;
}

/**
 * Streams the given files into a single deflate-compressed zip archive.
 */
export async function createZip(entries: ZipEntry[], destination: string): Promise<void> {
  if (entries.length === 0) throw new Error("Cannot create an empty archive");

  const output = createWriteStream(destination, { mode: 0o600 });
  const archive = archiver("zip", { zlib: { level: 9 } });

  const outputClosed = finished(output);
  // Prevent an unhandled rejection if the stream fails before we await it.
  outputClosed.catch(() => undefined);

  archive.on("warning", (error: Error) => {
    archive.destroy(error);
  });
  archive.on("error", (error: Error) => {
    output.destroy(error);
  });

  archive.pipe(output);
  for (const entry of entries) {
    archive.file(entry.sourcePath, { name: entry.name });
  }

  const finalized = archive.finalize();
  finalized.catch(() => undefined);

  // Whichever fails first should reject the job; never wait forever on a
  // stream that was destroyed by an archiver error.
  await Promise.race([finalized, outputClosed]);
  await outputClosed;
}
