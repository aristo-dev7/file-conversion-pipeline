# File Conversion & Compression Pipeline

A streaming, queue-backed batch file conversion service. Clients upload straight
to S3-compatible storage with presigned URLs, enqueue a batch, and download a
single zip of normalized results.

The API server never buffers file bodies. A separate BullMQ worker downloads each
batch into an isolated temporary directory, validates every file by its **magic
bytes**, converts or compresses it, zips the output, and uploads the archive —
cleaning up after itself even when a job fails.

![Node.js](https://img.shields.io/badge/node-%E2%89%A520-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)
![Fastify](https://img.shields.io/badge/Fastify-5-000000?logo=fastify&logoColor=white)
![BullMQ](https://img.shields.io/badge/BullMQ-5-DC382D?logo=redis&logoColor=white)
![S3 compatible](https://img.shields.io/badge/storage-S3--compatible-569A31?logo=amazons3&logoColor=white)

---

## Features

- **Zero-buffering API** — uploads go directly to S3 with presigned `PUT` URLs;
  the API only handles metadata.
- **Batch jobs** — submit up to `MAX_BATCH_FILES` objects and receive one zip.
- **Content-based validation** — `file-type` reads magic bytes instead of
  trusting extensions or client-supplied `Content-Type`.
- **Defense in depth** — executable headers (`#!`, `MZ`, ELF, Mach-O, Java class)
  and spoofed MIME types are rejected before conversion.
- **Streaming worker** — downloads and uploads stream to/from disk; archives are
  streamed into `archiver` at maximum deflate compression.
- **Guaranteed cleanup** — every job owns `TMP_DIR/{jobId}` and removes it in a
  `finally` block.
- **Typed and tested** — strict TypeScript, validated configuration, 65 unit/API
  tests plus an optional live integration suite.
- **Portable storage** — works with MinIO, RustFS, AWS S3, or any S3-compatible
  endpoint.

---

## Architecture

```text
                 ┌──────────────────────────────┐
                 │          Fastify API         │
  presign  ─────▶│  POST /uploads/presign       │──────▶ S3 presigned PUT URL
                 │  POST /jobs                  │
  enqueue  ─────▶│  GET  /jobs/:id              │──────▶ Redis / BullMQ
                 └──────────────────────────────┘
        ▲                         │
        │                         │ job payload
        │                         ▼
        │              ┌──────────────────────────────┐
        │              │         BullMQ worker        │
        │              │  download ─▶ validate bytes  │
        │              │  convert  ─▶ zip ─▶ upload   │
        │              │  always rm TMP_DIR/{jobId}   │
        │              └──────────────────────────────┘
        │                         │
        └──── GET /jobs/:id ◀─────┘   converted/{jobId}.zip in S3
```

Uploads are **not** proxied through the API. Only the final archive leaves the
worker, so large media never touches the API process.

---

## Supported formats

| Input                                       | Detected as | Output                                      |
| ------------------------------------------- | ----------- | ------------------------------------------- |
| JPEG, PNG, GIF, WebP                        | image       | JPEG, max 1920×1080, quality 80, auto-rotate |
| MP3, WAV, OGG                               | audio       | MP3, 192 kbps, video stripped               |
| PDF                                         | pdf         | Copied as-is, deflate-compressed in the zip |
| CSV (UTF-8, consistent delimiter per row)   | csv         | Copied as-is, deflate-compressed in the zip |

Every job produces exactly one archive: `converted/{jobId}.zip`.

Image conversion uses [Sharp](https://sharp.pixelplumbing.com/) (prebuilt
binaries bundled with npm). Audio conversion shells out through
[fluent-ffmpeg](https://github.com/fluent-ffmpeg/node-fluent-ffmpeg), so
**`ffmpeg` must be installed on the worker host**.

---

## Requirements

- **Node.js 20+**
- **Docker + Docker Compose** for local Redis and S3-compatible storage
- **FFmpeg** on the worker host for audio jobs
  (`sudo apt install ffmpeg`, `brew install ffmpeg`, …)
- npm 9+

---

## Quick start

```bash
git clone <your-repo-url>
cd file-conversion-pipeline

cp .env.example .env
npm install

# Redis + S3-compatible storage (bucket is created automatically)
npm run infra:up

# Terminal 1 — HTTP API on http://localhost:3000
npm run start:api

# Terminal 2 — background worker
npm run start:worker
```

Check that everything is up:

```bash
curl -s localhost:3000/health
# {"status":"ok"}
```

> **Storage note:** MinIO's published container images were withdrawn, so
> `docker-compose.yml` uses [RustFS](https://rustfs.com/), a drop-in
> S3-compatible server. The application only depends on the S3 API and works
> unchanged with MinIO or real AWS S3.

---

## End-to-end example

### 1. Request a presigned upload URL

```bash
curl -s localhost:3000/uploads/presign \
  -H 'content-type: application/json' \
  -d '{"filename":"photo.png","contentType":"image/png"}'
```

```json
{
  "key": "uploads/6f1c.../photo.png",
  "url": "http://localhost:9000/conversions/uploads/6f1c.../photo.png?X-Amz-...",
  "contentType": "image/png",
  "expiresIn": 3600
}
```

### 2. Upload directly to S3

Use the returned URL and the **same** `Content-Type`. The request never touches
the API:

```bash
curl -X PUT '<presigned-url>' \
  -H 'content-type: image/png' \
  --data-binary @photo.png
```

### 3. Enqueue a batch

```bash
curl -s localhost:3000/jobs \
  -H 'content-type: application/json' \
  -d '{"keys":["uploads/6f1c.../photo.png","uploads/a2b9.../table.csv"]}'
```

```json
{
  "jobId": "0d9e...",
  "status": "queued",
  "targetKey": "converted/0d9e....zip"
}
```

A single object can also be submitted as `{ "key": "uploads/..." }`.

### 4. Poll for completion

```bash
curl -s localhost:3000/jobs/0d9e...
```

```json
{
  "jobId": "0d9e...",
  "status": "completed",
  "result": "converted/0d9e....zip",
  "downloadUrl": "http://localhost:9000/conversions/converted/0d9e....zip?X-Amz-..."
}
```

While the job is running, `status` is one of BullMQ's states (`waiting`,
`active`, `completed`, `failed`, …). A failed job includes an `error` string
instead of a download URL.

---

## API reference

| Method | Path                 | Body                                        | Success        |
| ------ | -------------------- | ------------------------------------------- | -------------- |
| `GET`  | `/health`            | —                                           | `200`          |
| `POST` | `/uploads/presign`   | `{ filename, contentType }`                 | `200`          |
| `POST` | `/jobs`              | `{ keys: string[] }` or `{ key: string }`   | `202`          |
| `GET`  | `/jobs/:id`          | —                                           | `200` / `404`  |

### `POST /uploads/presign`

- `filename` — required, ≤ 255 characters. Sanitized before becoming a key.
- `contentType` — required, one of the [allowed MIME types](#supported-formats).
- Returns a key under `uploads/{uuid}/{filename}` and a presigned `PUT` URL valid
  for `PRESIGN_EXPIRES_SECONDS`.

### `POST /jobs`

- `keys` must be a non-empty array of keys returned by the presign endpoint
  (max `MAX_BATCH_FILES`; duplicates are collapsed).
- Keys must match the `uploads/` namespace — arbitrary bucket paths are rejected.
- Enqueues a BullMQ job and returns `202` immediately.

### `GET /jobs/:id`

- Returns the current BullMQ state.
- On `completed`, includes `result` and a presigned `downloadUrl`.
- On `failed`, includes `error`.

### Errors

All errors are JSON — `{ "error": "..." }`.

| Status | Meaning                                                            |
| ------ | ------------------------------------------------------------------ |
| `400`  | Invalid body, filename, MIME type, key, batch size, or job id      |
| `404`  | Unknown job id                                                     |
| `503`  | Redis/BullMQ unavailable while enqueueing                          |
| `500`  | Unexpected server error (details are logged, not returned)         |

---

## Configuration

Configuration is loaded from environment variables (`.env` is loaded via
`dotenv`) and validated at startup. Invalid values fail fast with a
`ConfigError`.

| Variable                  | Default                 | Description                              |
| ------------------------- | ----------------------- | ---------------------------------------- |
| `PORT`                    | `3000`                  | API listen port                          |
| `MINIO_ENDPOINT`          | `http://localhost:9000` | S3 endpoint (http/https)                 |
| `MINIO_ACCESS_KEY`        | `minioadmin`            | S3 access key                            |
| `MINIO_SECRET_KEY`        | `minioadmin`            | S3 secret key                            |
| `MINIO_BUCKET`            | `conversions`           | Bucket name; created if missing          |
| `MINIO_REGION`            | `us-east-1`             | Signing region                           |
| `MINIO_FORCE_PATH_STYLE`  | `true`                  | Path-style addressing (MinIO/RustFS)     |
| `REDIS_URL`               | `redis://localhost:6379`| BullMQ connection                        |
| `WORKER_CONCURRENCY`      | `4`                     | Jobs processed in parallel per worker    |
| `TMP_DIR`                 | `/tmp`                  | Root for per-job work directories        |
| `MAX_BATCH_FILES`         | `50`                    | Maximum files per job (hard cap: 1000)   |
| `PRESIGN_EXPIRES_SECONDS` | `3600`                  | Presigned URL lifetime (60 – 604800)     |

---

## How a job is processed

1. The API validates the batch and enqueues `{ jobId, keys, targetKey }`.
2. The worker re-validates the payload (job id, key namespaces, batch size) —
   the queue is never trusted blindly.
3. Each object streams to `TMP_DIR/{jobId}/input/`.
4. Only the first 64 KiB is read for validation: executable signatures are
   rejected, then `file-type` and a conservative CSV check determine the
   category. Extensions and client MIME types are ignored.
5. The file is converted according to its detected category.
6. Converted files are streamed into a single deflate-9 zip with sanitized,
   index-prefixed entry names.
7. The zip is streamed to `converted/{jobId}.zip`.
8. `TMP_DIR/{jobId}` is removed in a `finally` block, success or failure.

---

## Security model

- **Magic-byte detection** (`src/security/mimeValidator.ts`) is the source of
  truth for file type — never the filename or upload `Content-Type`.
- **Executable header blocklist:** shebang, PE/DOS, ELF, Mach-O, and Java class
  signatures are rejected outright.
- **Strict CSV checks:** valid UTF-8, no binary control characters, a delimiter
  (`;`, `,` or tab), and a consistent column count across sampled rows.
- **Namespace enforcement:** source keys must be `uploads/...`; target keys must
  be `converted/*.zip`. `..` traversal is rejected.
- **Filename sanitization:** path separators and unexpected characters are
  stripped before names become keys or archive entries.
- **Small API surface:** the API body limit is 64 KiB, so only metadata is
  accepted; file bytes go straight to storage.
- **Safe error responses:** unexpected 5xx details are logged, not returned.

---

## Development

| Script              | Purpose                                          |
| ------------------- | ------------------------------------------------ |
| `npm run start:api` | Start the Fastify API with `tsx`                 |
| `npm run start:worker` | Start the BullMQ worker with `tsx`            |
| `npm run build`     | Strict TypeScript typecheck (`tsc --noEmit`)     |
| `npm test`          | Run the Vitest suite once                        |
| `npm run test:watch`| Run Vitest in watch mode                         |
| `npm run bench`     | End-to-end throughput/latency benchmark          |
| `npm run infra:up`  | Start Redis + S3-compatible storage              |
| `npm run infra:down`| Stop infrastructure and delete its volumes       |

### Continuous integration

GitHub Actions runs `npm ci`, `npm run build`, and `npm test` on every push to
`main`/`master` and every pull request, across Node.js 20, 22, and 24. The live
integration suite stays opt-in because it requires Redis and S3-compatible
storage.

### Tests

```bash
npm run build
npm test
```

The unit/API suites cover config validation, key handling, MIME/CSV validation,
converters, zip creation, job processing, and every route — no infrastructure
required. A live integration suite is skipped by default and runs against real
Redis + S3-compatible storage:

```bash
docker compose up -d
RUN_INTEGRATION=1 npx vitest run tests/integration.test.ts
```

Audio tests are skipped automatically when `ffmpeg` is not installed.

### Benchmark

With infrastructure and the worker running:

```bash
BENCH_JOBS=100 npm run bench
```

The benchmark generates image, CSV, PDF, and (when FFmpeg is available) audio
fixtures, uploads them, enqueues `BENCH_JOBS` jobs, and reports enqueue
throughput, pipeline throughput, average, p50, and p95 latency. Tunables:
`BENCH_JOBS`, `BENCH_POLL_MS`, `BENCH_TIMEOUT_MS`.

---

## Project layout

```text
.
├── bench.ts                     # end-to-end benchmark harness
├── docker-compose.yml           # Redis + RustFS + bucket bootstrap
├── src
│   ├── api
│   │   └── server.ts            # Fastify routes, DI, graceful shutdown
│   ├── security
│   │   └── mimeValidator.ts     # magic-byte, executable, UTF-8/CSV checks
│   ├── shared
│   │   ├── config.ts            # validated environment config
│   │   ├── keys.ts              # object-key and filename sanitization
│   │   ├── main.ts              # ESM entrypoint detection
│   │   ├── queue.ts             # BullMQ queue + Redis options
│   │   └── s3.ts                # S3 client, bucket bootstrap, presigns, streams
│   └── worker
│       ├── archive.ts           # streamed zip creation
│       ├── converters.ts        # Sharp / FFmpeg / document handlers
│       ├── index.ts             # BullMQ worker entrypoint
│       └── processJob.ts        # per-job pipeline + guaranteed cleanup
└── tests                        # unit, API, and optional integration suites
```

---

## Operational notes

- The API and worker are **separate processes**; both must reach Redis and S3.
- `ensureBucket` runs at startup, so the bucket does not have to pre-exist.
- Jobs are attempted once (`attempts: 1`) — retries are intentionally left to
  the caller by re-submitting keys.
- Completed job records are kept for 24 hours / 1,000 jobs; failed records for
  7 days / 1,000 jobs.
- Uploads are stored in the bucket; use a lifecycle rule if you want automatic
  expiry of the `uploads/` prefix.
- For production, replace the default credentials, enable TLS on Redis (`rediss://`),
  and run the worker somewhere with fast local disk and FFmpeg installed.

---

## License

Released under the [MIT License](LICENSE). © 2026 Anish S. Devasthali.
