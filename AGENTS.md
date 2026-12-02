# Project Rules: High-Performance File Conversion & Compression Pipeline
- Stack: Node.js 20+, TypeScript (strict), Fastify, BullMQ, ioredis, @aws-sdk/client-s3 + @aws-sdk/s3-request-presigner (MinIO S3-compatible), file-type (magic-byte MIME validation), sharp, fluent-ffmpeg, archiver, Vitest, Docker Compose.
- Core Architecture:
  1. `docker-compose.yml`: Redis 7 + MinIO (auto-creating bucket `conversions` on startup).
  2. `src/shared/`: Typed config, S3 client wrapper (pre-signed PUT/GET, stream download/upload), and BullMQ queue definitions.
  3. `src/security/mimeValidator.ts`: Strict binary magic-byte inspection via `file-type` + safe UTF-8/CSV text check; reject spoofed extensions and executable headers before processing.
  4. `src/worker/`: Independent BullMQ worker process with configurable concurrency; downloads batch from S3 to isolated `/tmp/{jobId}`, validates magic bytes, converts/compresses (Sharp images, FFmpeg audio, compressed CSV/PDF), streams into `archiver` `.zip`, uploads `.zip` to S3, and always cleans `/tmp/{jobId}` in `finally`.
  5. `src/api/`: Fastify REST API (`POST /uploads/presign`, `POST /jobs`, `GET /jobs/:id`) with zero file buffering on the API server.
- Token-Saving Rules: Keep responses concise. Batch file edits. Never read `node_modules/` or `dist/`. Run `npm test` after each phase.