# Rebuild Plan

Rebuilding the file conversion pipeline against `AGENTS.md`, one phase at a time.
Each phase ends with a build/test gate and a short review before moving on.

## Phase 1 — Foundation & Configuration
- [x] ESM TypeScript config (`NodeNext`, strict) and npm scripts
- [x] `docker-compose.yml`: Redis 7 + MinIO with auto-created `conversions` bucket
- [x] `.env.example` with all supported variables
- [x] `src/shared/config.ts`: typed, validated config loader

## Phase 2 — Shared Infrastructure
- [x] `src/shared/s3.ts`: client factory, bucket bootstrap, streamed download/upload, presigned PUT/GET
- [x] `src/shared/queue.ts`: typed BullMQ queue + Redis URL parsing
- [x] `src/shared/keys.ts`: object-key/filename sanitization
- [x] `src/shared/main.ts`: ESM entrypoint detection

## Phase 3 — Security
- [x] `src/security/mimeValidator.ts`: magic-byte detection via `file-type`, executable-header rejection, safe UTF-8/CSV detection

## Phase 4 — Worker
- [x] `src/worker/converters.ts`: Sharp image, FFmpeg audio, CSV/PDF passthrough
- [x] `src/worker/archive.ts`: deflate zip creation
- [x] `src/worker/processJob.ts`: isolated `/tmp/{jobId}`, per-file validation, conversion, zip + upload, guaranteed cleanup
- [x] `src/worker/index.ts`: BullMQ worker with graceful shutdown

## Phase 5 — API
- [x] `src/api/server.ts`: `POST /uploads/presign`, `POST /jobs`, `GET /jobs/:id`, `/health`
- [x] Zero file buffering on the API server
- [x] Dependency-injected routes for testability

## Phase 6 — Tests, Tooling & Verification
- [x] Unit tests: config, keys, MIME validator, converters, zip, worker, API (65 unit/API tests)
- [x] Optional integration test (gated by `RUN_INTEGRATION=1`)
- [x] `bench.ts` rebuilt against the new contract
- [x] `npm run build` + `npm test` green
- [x] Live integration run against RustFS (S3-compatible) + Redis
- [x] Final full-project review (self-audit; independent agent blocked by quota)

## Phase 7 — Repository Polish
- [x] GitHub Actions CI workflow (Node 20/22/24: `npm ci`, typecheck, tests)
- [x] MIT `LICENSE`
- [x] README: CI + license sections

## Contracts
- Upload: `POST /uploads/presign { filename, contentType } -> { key, url, contentType, expiresIn }`
- Enqueue: `POST /jobs { keys: string[] }` (or `{ key }`) `-> { jobId, status, targetKey }`
- Status: `GET /jobs/:id -> { jobId, status, result?, downloadUrl?, error? }`
- Worker derives the converter from validated magic bytes, never from client input.
- Output: `converted/{jobId}.zip` in the `conversions` bucket.
