# Big test cases: upload, storage and judging

_Implemented on branch `feature/big-test-cases` (from `chore/development_server_new` at `e251e3a6`), 30 Nov 2026. Section 10 says what was built and how to deploy it._

## Summary

- **Upload:** the browser gzips each test file and sends it in its own request into an _upload session_. A final **commit** checks the whole set and publishes it as a new **version**. Small hand-typed tests keep using the current form.
- **Storage:** files go to the private S3 bucket the app already uses, under `coding-tests/blobs/<sha256>.gz`. Postgres stores only metadata: names, sizes, hashes and short previews. A version is never edited, so a running submission keeps the tests it started with.
- **Starting an upload:** the admin declares the parameter names and data types, the output data type and the number of tests. Each file is then checked against those types. A question no longer needs inline tests; its tests can all be uploaded.
- **Students:** uploaded tests are hidden. Students see pass/fail, time and memory, never the files. _Run_ and _Submit_ both execute every test, so a student knows before submitting that a test fails.
- **Judging:** tests are read through an in-memory cache keyed by content hash, so S3 is read once per file per server, not once per click. Judge0 batches are split by count (at most 20) and size (at most 8 MB). Polling asks only for status.
- **Fix the judge first.** Today every Run and Submit sends all tests in one Judge0 batch, then downloads every test's input and expected output again on each 500 ms poll. A question with more than 20 tests can't be judged at all. This needs fixing even without the upload feature.
- **Size ceiling:** storing and uploading 100 MB per question is easy; judging it is not, because every Submit re-sends all tests to Judge0. Default cap: 30 MB per question until Judge0 is self-hosted.

## Assumptions

The brief left four blanks. This design assumes:

| Blank               | Assumed                                                                                                                                  |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Growth              | Up to 200 tests / 100 MB per question (the brief's example). The design handles it; the default cap is lower (see [Limits](#33-limits)). |
| Frontend framework  | Not sure → plain JavaScript examples, with notes for React.                                                                              |
| Storage             | Not decided → S3, the bucket the app already uses.                                                                                       |
| Reference prototype | None given → not used.                                                                                                                   |

## 1. What the code does today

### 1.1 Stack

| Area         | Today                                                                                                                                                                                                                                                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server       | NestJS 10 on Express 4, TypeScript, Node 20 (`node:20-alpine`), Docker on EC2 behind nginx (the nginx config isn't in this repo). The repo's compose files define one container per environment. Production may run more copies; nothing below depends on that.                                                                             |
| Database     | PostgreSQL through Drizzle ORM 0.33 and node-postgres. The whole app shares **one `pg.Client`**, not a pool ([src/db/index.ts](../src/db/index.ts#L10)).                                                                                                                                                                                    |
| Files        | AWS S3 with `@aws-sdk/client-s3` v3. Private bucket `S3_BUCKET_NAME` in `ap-south-1`; downloads go through short-lived signed URLs ([content.service.ts](../src/controller/content/content.service.ts)). Multer handles the existing PDF and image uploads.                                                                                 |
| Auth         | JWT bearer tokens (`JwtMiddleware` plus the global `JwtAuthGuard`). Question writes need role `admin`, `instructor` or `ops` (`RolesGuard`). The global `OrgAuthorizationGuard` checks the `:orgId` in the URL, and **skips the check when the URL has none** ([org-authorization.guard.ts](../src/guards/org-authorization.guard.ts#L59)). |
| Judge        | Hosted Judge0 through RapidAPI (`RAPID_BASE_URL`, `RAPID_API_KEY`, `RAPID_HOST`), called with axios.                                                                                                                                                                                                                                        |
| Body parsing | [main.ts](../src/main.ts#L26-L33) registers `bodyParser.json({ limit: '10mb' })`, with a `verify` hook that copies every JSON body into `req.rawBody` (only the Zoom webhook uses it). Nest then skips its own JSON parser and adds its urlencoded parser (100 KB default).                                                                 |

### 1.2 How questions and tests are created and stored

| Endpoint                                             | Roles                  | What it does                                                                                                                                                                     |
| ---------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /codingPlatform/:orgId/create-question`        | admin, instructor, ops | Question plus all tests in one JSON body (`CreateProblemDto`).                                                                                                                   |
| `PUT /codingPlatform/:orgId/update-question/:id`     | admin, instructor, ops | Question plus the **full** test list again (at least 2). Tests with an `id` are updated one by one, tests without one are inserted, and tests missing from the list are deleted. |
| `POST /codingPlatform/add-test-case/:question_id`    | admin, instructor, ops | Adds one test. No `orgId`, so no org check.                                                                                                                                      |
| `DELETE /codingPlatform/delete-testcase/:id`         | admin, instructor, ops | Deletes one test (keeps at least 2). No org check.                                                                                                                               |
| `GET /codingPlatform/:orgId/get-coding-question/:id` | any logged-in user     | Question, every test and the generated starter code. Students use it.                                                                                                            |
| `GET /content/:orgId/allCodingQuestions`             | admin list             | A page of questions, each with every test. Without `limit`, every question.                                                                                                      |

The chapter and assessment endpoints in `content.service.ts` also include every test of each coding question.

A test is **not text**. It is a list of typed parameter values, stored as JSONB in `zuvy_test_cases(id, question_id, inputs, expected_output, version)`:

```json
{
  "inputs": [
    {
      "parameterName": "studentInfo",
      "parameterType": "jsonType",
      "parameterValue": [{ "name": "prem", "age": 45 }]
    },
    { "parameterName": "age", "parameterType": "int", "parameterValue": 45 }
  ],
  "expectedOutput": { "parameterType": "int", "parameterValue": 10 }
}
```

The first test (lowest id) also defines the question's function signature. `generateTemplates` builds the starter code for each language from that test's parameter names and types and from the output type. The C++ generator also scans every test's values to choose `int` or `double` for numeric arrays.

Results go to two tables:

- `zuvy_practice_code`: one row per Run or Submit.
- `zuvy_test_cases_submission`: one row per test per Submit, with status, token, stdout, stderr, time and memory. Its `testcast_id` references `zuvy_test_cases(id)` **with `ON DELETE CASCADE`**.

The only size limit on tests is the 10 MB body limit.

### 1.3 How tests are judged

`submitCodeBatch` in [codingPlatform.service.ts](../src/controller/codingPlatform/codingPlatform.service.ts#L37-L232) handles `POST /codingPlatform/practicecode/questionId/:questionId?action=run|submit`:

1. It loads the question with **every** test from Postgres, on every click, Run included.
2. It builds each test's stdin, **one line per parameter**. Numbers, booleans and strings use `toString()`. JSON-typed values use `JSON.stringify` (compact, one line), or `formatForJavaStrict` for language 96 (Java). The expected output is built the same way.
   - The starter code reads exactly one line per parameter, and prints JSON compactly (`JSON.stringify` in JS, `json.dumps(..., separators=(",", ":"))` in Python).
3. It sends **all tests in one** `POST /submissions/batch?base64_encoded=true`, with stdin and expected output base64-encoded. Judge0 does the comparison.
4. It polls `GET /submissions/batch` every 500 ms, at most 30 times (15 s). Each poll asks for every test's `stdout`, `stderr` and `compile_output`, **and its `stdin` and `expected_output`**, not base64-encoded.
5. _Run_ saves the code in `zuvy_practice_code` and returns every test's result: stdin, expected output and stdout. _Submit_ also inserts one `zuvy_test_cases_submission` row per test, with the full stdout and stderr, and returns the same data.

### 1.4 What breaks or gets slow with big tests

| #   | Where                 | What happens                                                                                                                                                                                                                                                                                                                                  |
| --- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Admin browser         | 20 textareas of 30,000 lines each freeze the page (your 4.6 s measurement). The full text also sits in component state.                                                                                                                                                                                                                       |
| 2   | Save request          | Create and update send every test in one JSON body. Above 10 MB the server answers 413, and nginx may cut it off sooner: its default limit is 1 MB unless `client_max_body_size` is set (check). Any failure means sending everything again.                                                                                                  |
| 3   | Server memory         | Each JSON body is held four times: the raw Buffer, the `rawBody` string copy, the parsed object and the validation pipe's transformed copy.                                                                                                                                                                                                   |
| 4   | Database              | Every save rewrites every test (one `UPDATE` per test, full JSONB) in one transaction, on the app's **only** connection. Other users' queries wait behind it. Because Drizzle runs transactions on that same `pg.Client`, queries other requests send in the meantime run _inside_ the save's transaction, and roll back with it if it fails. |
| 5   | History               | Tests left out of an update are deleted, and the cascade deletes students' per-test results for them. Tests edited in place change what old results point to. A Submit running during a save can fail while inserting results for a deleted test, after its `zuvy_practice_code` row was already written.                                     |
| 6   | Opening a question    | `get-coding-question`, chapter and assessment responses carry every test in full: multi-MB responses. Students can also read every expected output; nothing is hidden today.                                                                                                                                                                  |
| 7   | Run/Submit            | Every click reloads every test from Postgres over the single connection.                                                                                                                                                                                                                                                                      |
| 8   | One Judge0 batch      | By default Judge0 accepts at most 20 submissions per batch (`MAX_SUBMISSION_BATCH_SIZE`; check the hosted value). So a question with more than 20 tests can't be judged. The ~10 MB request limit also applies to the **sum** of all tests: 20 × (210 KB input + 210 KB output) ≈ 11 MB, which is rejected today.                             |
| 9   | Polling               | Each poll downloads every test's stdin, expected output and stdout again: about 4 MB or more per poll for 20 inputs of 210 KB, and up to 30 polls per click. One test printing invalid UTF-8 makes Judge0 reject the whole poll, because it uses `base64_encoded=false`.                                                                      |
| 10  | Output size           | Judge0 limits the files a program writes (`max_file_size`) to 1 MB by default, 4 MB at most, and stdout is written to a file. So a correct program printing more than 1 MB will most likely fail with a runtime error (SIGXFSZ). The code never sets `max_file_size`. Verify this with one test.                                              |
| 11  | Responses and storage | Run and Submit return stdin, expected output and stdout for every test. Submit stores the full stdout and stderr of every test. `getPracticeCode` and `testcases/submission/:id` return them again, together with every test's inputs.                                                                                                        |
| 12  | Admin list            | `allCodingQuestions` returns every test of every question on the page.                                                                                                                                                                                                                                                                        |

### 1.5 Checking the numbers in the brief

| Claim                                                          | Finding                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 20 textareas froze the page for ~4.6 s; a file list took 10 ms | Not measured here (the frontend isn't in this repo), but expected. A textarea lays out every line it holds, and a controlled input copies the whole string on each change. A list of names has nothing big to render.                                                       |
| One JSON body is slow and fragile                              | Confirmed in the code: rows 2–5 above. If a value is sent as a string, JSON escaping also adds 12–20% on synthetic files shaped like yours.                                                                                                                                 |
| Per-file gzip: 4.2 MB → 94 KB                                  | Plausible, but it depends on the data. On synthetic files shaped like yours (30,000 lines, 230–370 KB), gzip gave 3.4× on random numbers and 10.6× on repeated objects; 45× means your data is very repetitive. Set limits on unzipped bytes, never on compressed ones.     |
| Base64 adds 33%                                                | Confirmed: exactly 4/3, and both stdin and expected output are encoded.                                                                                                                                                                                                     |
| ~10 MB request limit → at most ~6 MB per test                  | The arithmetic holds for one request: 6 MB × 4/3 = 8 MB, plus the source code. But today all tests share **one** request, so the limit covers the whole question. And Judge0 caps program output at 1 MB by default. Per test: **input at most 5 MB, output at most 1 MB.** |

One more fact: pretty-printed JSON never reaches Judge0 today. The judge compacts JSON-typed values, which made the synthetic files 38% smaller. Uploaded files must be compacted the same way, because the starter code reads one line per parameter.

## 2. Options

| Option                                         | Today's 4 MB       | 100 MB                    | Retry      | When errors show                                                                | Extra setup                                                                        | Verdict                        |
| ---------------------------------------------- | ------------------ | ------------------------- | ---------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------ |
| One JSON body                                  | Barely (10 MB cap) | No                        | Resend all | After the whole body                                                            | None                                                                               | Small tests only               |
| One multipart request                          | Yes                | Memory and proxy limits   | Resend all | After the whole upload                                                          | None                                                                               | No                             |
| **One request per file, gzipped, then commit** | Yes                | Yes (a few MB compressed) | Per file   | Per file, immediately                                                           | None                                                                               | **Pick**                       |
| Presigned direct-to-S3 uploads                 | Yes                | Yes                       | Per file   | Only after commit, because the server must download every file back to check it | Bucket CORS; a presigned PUT can't cap size (needs presigned POST); orphan cleanup | Not needed at this size        |
| One zip file                                   | Yes                | Memory                    | Resend all | After unzipping                                                                 | Zip library; zip-bomb and path checks                                              | Later, unzipped in the browser |

Why one request per file:

- **Small requests.** Each request carries one gzipped file, and memory per request is bounded. A file of numbers gzips to about a quarter of its size, so a 5 MB input is still about 1.1 MB: over nginx's default limit of 1 MB (see "Deploying", step 4).
- **Immediate errors.** Each file is checked the moment it arrives, and the error shows next to that file.
- **Cheap retries.** A failed file is retried alone. 200 files means 200 small requests, 4 at a time.
- **No new setup.** Same auth, CORS and S3 client.
- **Presigned uploads aren't worth it here.** They pay off when single files are hundreds of MB, and Judge0's limits keep ours under 16 MB.

## 3. Design

### 3.1 Flow

```
 Admin browser                    API (NestJS)                            S3 / Postgres
 ─────────────                    ────────────                            ─────────────
 1 pick files, pair 01.in/01.out
 2 POST …/test-uploads  ────────▶ create session, keep the signature  ──▶ zuvy_coding_test_uploads row
 3 PUT …/files/01.in (gzip) ────▶ unzip (≤ 16 MB) → UTF-8 → clean     ──▶ coding-tests/blobs/<sha256>.gz
   × N, 4 in parallel             → canonical form → limits → hash        + file entry in the session
 4 POST …/commit ───────────────▶ pairs, counts, totals, version check ─▶ zuvy_coding_test_sets row (version N+1)
                                                                          question.active_test_set_id = it
 Student Submit ────────────────▶ active version → files by hash      ──▶ S3 only on a cache miss
                                  (memory cache) → batches → Judge0
```

### 3.2 What a test file contains

- A test is a pair of files, `<name>.in` and `<name>.out`. The name has 1–64 characters (`A–Z a–z 0–9 _ -`) and starts with a letter or digit. Tests run in natural order (`2` before `10`).
- Every question is a function question with typed parameters. When an upload starts, the admin declares the **signature**: each parameter's name and data type, in order, and the output data type. If the question has inline tests, the declared signature must match them (409 `SIGNATURE_MISMATCH`). The server turns each file into exactly the text the judge sends (the _canonical form_), checking **every value against its declared type**:
  - **One-line types:**
    - `int` (32-bit), `long` (64-bit), `short` and `byte`: integers within their range;
    - `float`, `double`: numbers;
    - `bool`: `true` or `false`, any case;
    - `char`: exactly one character;
    - `str`: any line.
  - **JSON types:**
    - `arrayOfnum`, `arrayOfStr` and `arrayOfChar`: arrays of numbers, strings or single characters;
    - `arrayOfObj`: an array of objects;
    - `object`, `map`: an object;
    - `jsonType`: any JSON value.
  - A value of the wrong type is refused with 422 `BAD_VALUE`, naming the file, line, parameter and expected type (for example "element 5 is the text "abc"").
  - **`.in`:** the values, in parameter order. A JSON-typed value (`arrayOfnum`, `arrayOfStr`, `object`, `jsonType` and so on) may be pretty-printed over many lines; it is parsed and compacted to one line. A number, boolean or string value takes exactly one line. Nothing may follow the last value. The result is one line per parameter joined by `\n`: the same bytes `submitCodeBatch` builds now.
  - **`.out`:** a JSON-typed output is parsed and compacted. Any other output is kept as text.
- Every file gets the same cleanup:
  - It must be valid UTF-8 (strict decode).
  - A leading byte-order mark (BOM) is removed.
  - CRLF and CR line endings become LF.
  - Each change is returned as a warning.
- So for JSON values, **checking and compacting JSON is required, not optional**: the starter code reads one line per parameter and prints compact JSON.
- Java (language 96) gets the `formatForJavaStrict` form, derived from the canonical text at judge time, the same way inline tests get it today. That form is JSON with no quotes around text values; objects keep their braces, because the Java starter code knows an object only by them.
- The C++ starter code needs to know whether numeric arrays contain decimals. The upload records this per parameter, the commit stores it with the version (`numeric_hints`), and template generation uses it along with the inline tests.
- Full-program (stdin/stdout) questions could use the same pipeline later, without the signature step. Their files would be used as they are after the cleanup above, and JSON compaction would become an optional checkbox.

**Inline tests and uploaded tests live side by side:**

- _Inline tests_ (the JSONB rows) are optional. If a question has them, they are the examples students see, and the first one defines the starter code.
- _Uploaded tests_ (one versioned set per question) are hidden: students never receive their content. A question with no inline tests gets its starter code from the uploaded version's signature.
- _Run_ and _Submit_ both execute every test, inline and uploaded.
- If a question has an uploaded set, changing its parameters must be refused (409) until a matching set is uploaded. Otherwise the files would no longer fit the starter code.

### 3.3 Limits

| Limit                                          | Value                             | Why                                                                                                                | Error                                       |
| ---------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| File size after unzipping                      | 16 MB                             | Room for pretty-printed JSON that compacts to under 5 MB; bounds memory per request                                | 413 `FILE_TOO_LARGE`                        |
| Request size at nginx (`client_max_body_size`) | 20 MB                             | Above the file limit, so uncompressed uploads still pass                                                           | 413 from nginx                              |
| Canonical `.in`                                | 5 MB                              | 5 MB input + 1 MB output = 6 MB, which is 8 MB in base64 plus source: under the ~10 MB request limit               | 422 `IN_TOO_LARGE`                          |
| Canonical `.out`                               | 1 MB                              | Judge0's default output limit. Raise it to 4 MB only after checking `GET /config_info` and sending `max_file_size` | 422 `OUT_TOO_LARGE`                         |
| Tests per version                              | 200                               | Assumed growth                                                                                                     | 422 `TOO_MANY_TESTS`                        |
| Total canonical bytes per version              | 30 MB (configurable up to 100 MB) | Every Submit re-sends all of it to Judge0 (see below)                                                              | 422 `TOTAL_TOO_LARGE`                       |
| Tests per session                              | The declared `testCount`          | Uploads beyond it are refused; the commit needs exactly that many                                                  | 422 `TOO_MANY_TESTS`, `TEST_COUNT_MISMATCH` |
| Session lifetime                               | 24 h                              |                                                                                                                    | 409 `UPLOAD_CLOSED`                         |
| Content encodings                              | `gzip`, `deflate`, none           | What body-parser can unzip                                                                                         | 415 `UNSUPPORTED_ENCODING`                  |

All of these should come from environment variables.

**Why the total defaults to 30 MB.** At 100 MB per question, each Submit sends about 133 MB of base64 to the hosted Judge0 over the internet, in at least 17 batches. It also counts 200 submissions against the RapidAPI plan (check whether the plan bills per submission). For example, 100 students × 3 Submits ≈ 40 GB. Before going above ~30 MB, self-host Judge0 in the same AWS region. That also lets you raise its batch and output limits.

**Gzip bombs, archives and file names.**

- The upload route uses body-parser's raw parser. It counts _unzipped_ bytes and stops reading at 16 MB, so a small gzip that expands hugely never fills memory. Encodings other than gzip and deflate get 415.
- nginx caps the compressed size.
- The server never opens archives, so zip-slip and nested archives aren't a risk.
- The file name comes from the URL and must match the pattern exactly; anything else gets 400. It is never used as a file path or S3 key; keys are content hashes.

```ts
// The only route that takes raw bytes. body-parser unzips gzip/deflate (inflate
// is on by default) and stops at 16 MB of unzipped data with a 413. The global
// JSON parser ignores application/octet-stream, so it never touches this body.
// Map body-parser's errors (413, 415, 400 for broken gzip) into the error
// envelope with an exception filter on this controller.
consumer
  .apply(bodyParser.raw({ type: 'application/octet-stream', limit: '16mb' }))
  .forRoutes({
    path: 'codingPlatform/:orgId/questions/:questionId/test-uploads/:uploadId/files/:fileName',
    method: RequestMethod.PUT,
  });
```

### 3.4 Storage and versioning

**S3.** The same private bucket (`S3_BUCKET_NAME`), with a new prefix: `coding-tests/blobs/<sha256 of the canonical content>.gz`, holding the gzipped canonical bytes.

- Identical files are stored once.
- An object never changes after it is written, so a cache can never serve stale data.
- A new version that changes one test adds one object; the other files are shared.
- Admins download files through short-lived signed URLs, as `content.service.ts` already does for PDFs.

**Postgres (metadata only):**

```sql
-- One row per upload session.
CREATE TABLE zuvy_coding_test_uploads (
  id uuid PRIMARY KEY,
  question_id integer NOT NULL REFERENCES zuvy_coding_questions(id) ON DELETE CASCADE,
  base_version integer,               -- version the admin started from; NULL = none yet
  signature jsonb NOT NULL,           -- parameter names/types and output type the admin declared
  test_count integer NOT NULL,        -- how many tests the admin said they will upload
  files jsonb NOT NULL DEFAULT '{}',  -- "07.in" -> {sha256, bytes, rawBytes, rawSha256, preview, warnings, numericHints, uploadedAt}
  status varchar(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'committed')),
  committed_test_set_id integer,
  created_by bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

-- One row per published version. Never updated after insert.
CREATE TABLE zuvy_coding_test_sets (
  id serial PRIMARY KEY,
  question_id integer NOT NULL REFERENCES zuvy_coding_questions(id) ON DELETE CASCADE,
  version integer NOT NULL,
  tests jsonb NOT NULL,               -- [{name, in: {sha256, bytes, preview}, out: {sha256, bytes, preview}}], in run order
  test_count integer NOT NULL,
  total_bytes bigint NOT NULL,
  signature jsonb NOT NULL,
  numeric_hints jsonb,
  upload_id uuid NOT NULL UNIQUE,     -- makes commit idempotent
  created_by bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (question_id, version)
);

ALTER TABLE zuvy_coding_questions
  ADD COLUMN active_test_set_id integer REFERENCES zuvy_coding_test_sets(id) ON DELETE SET NULL;

ALTER TABLE zuvy_test_cases_submission
  ADD COLUMN test_set_id integer REFERENCES zuvy_coding_test_sets(id),
  ADD COLUMN test_name varchar(64);   -- for uploaded tests; testcast_id stays NULL
```

- Parallel uploads add their entry in one statement, `UPDATE … SET files = files || jsonb_build_object($name, $meta) WHERE id = $id AND status = 'open'`, so concurrent requests can't overwrite each other.
- The commit re-checks every limit, so the per-file checks during upload don't need to be race-free.

**Versioning rules:**

- A commit inserts version N+1 and moves `active_test_set_id`, in one short transaction that locks the question row. Nothing is overwritten or deleted.
- A Run or Submit reads `active_test_set_id` once, at the start, and uses that version to the end. A commit during judging doesn't affect it.
- Results of uploaded tests store `test_set_id` and `test_name`, so history keeps pointing at the exact data that was judged.
- If two admins edit at once, the commit must carry a `baseVersion` equal to the current version. Otherwise it gets 409 `VERSION_CONFLICT`, and the second admin reloads.
- To edit a few tests:
  1. Create a session with `startFrom: "active"`. It is pre-filled with the current version's files; nothing is copied, because the objects are shared.
  2. Upload the changed files and delete the removed ones.
  3. Commit.
- Keep every version: each is one small row, and the files are shared. Rolling back means pointing `active_test_set_id` at an older version (later).

**Cleanup:**

- A daily job deletes open sessions past `expires_at`. The app already uses `@nestjs/schedule`.
- Files uploaded to sessions that were never committed stay in S3. They are small. A weekly job can later delete objects that are older than 7 days and referenced by no version and no open session. This can wait.

### 3.5 Reading tests at Run and Submit time

Both Run and Submit execute every test, inline and uploaded. **S3 is not read on every click.** Each server reads a file from S3 once, and after that it comes from memory:

```
Submit → question row (+ inline tests, as today) → active_test_set_id
       → version's file list: cached by test_set_id (immutable)
       → each file: memory cache by sha256 → on a miss, S3 GetObject + gunzip
       → stdin and expected output (Java form derived and cached for language 96)
```

- **Cache keys.** The file list is keyed by question + version (`test_set_id`), and each file by its content hash. Neither key ever changes meaning, so nothing needs invalidating, and a new version reuses the unchanged files already in memory.
- **Memory cache** (`TEST_CACHE_MAX_MB`, default 256): holds the files of dozens of questions at today's size. When it is full, the least recently used files are dropped first. Concurrent misses for the same file share one download, so 100 students clicking Run together cause one read.
- **Disk cache** (`TEST_DISK_CACHE_MB`, default 1024; `0` turns it off): the server's own disk, between memory and S3. It survives app restarts and keeps files the memory cache had to drop. It is wiped on each deploy, when the container is rebuilt. Each file's hash is checked on read; a damaged copy is deleted and read again from S3.
- **Prefetch:** when a student opens a question, and right after a commit, its files are loaded into memory in the background, so even the first Run reads no S3. Files uploaded through a server are already in that server's memory.
- **No stale copies:** files are named by their content hash and never change, so nothing has to be invalidated. A new version reuses the cached files it shares with the old one.
- The real cost of a Run is sending the tests to Judge0, not reading them.

**Judge0 calls.** These changes help inline tests too:

- Pack submissions into batches of at most 20 (read `max_submission_batch_size` once from `GET /config_info`) and at most 8 MB of JSON. Send 2–3 batches at a time.
- Stop sending batches once one comes back with _Compilation Error_: every test would fail the same way.
- Poll with `fields=token,status_id,time,memory` only. When all are done, fetch `stdout,stderr,compile_output` (base64-encoded) only for failed inline tests. Never fetch `stdin` or `expected_output` back; we already have them.
- Set `max_file_size` on submissions whose expected output is close to 1 MB, but only once the `.out` limit is raised.
- Send `memory_limit` 512000 (KB) with every submission. Judge0's own limit is 256 MB, and Java needs about 258 MB to read a 5 MB test, so it was killed with "Runtime Error (NZEC)".
- Make the polling deadline grow with the number of batches, instead of a fixed 15 s.
- Responses: inline tests as today, but with stdout and expected output cut to 8 KB. Uploaded tests return only name, status, time and memory, and that's all that gets stored for them.

```ts
// Pack Judge0 submissions (base64 strings already built) by count and size.
function packBatches(subs, maxCount = 20, maxBytes = 8 * 1024 * 1024) {
  const batches = [];
  let current = [];
  let bytes = 0;
  for (const s of subs) {
    const size =
      s.stdin.length + s.expected_output.length + s.source_code.length + 200;
    if (
      current.length &&
      (current.length === maxCount || bytes + size > maxBytes)
    ) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(s);
    bytes += size;
  }
  if (current.length) batches.push(current);
  return batches;
}
```

### 3.6 Background jobs

- **Upload and commit don't need one.** Each file is checked inside its own request. Compacting 20 synthetic files of 230–370 KB took 42–71 ms in total, so even a 16 MB file should take well under a second. The commit only touches metadata. If parsing big files ever holds the server up, move that step to a worker thread.
- **Now:** a daily job that deletes expired sessions.
- **Later:**
  - A weekly job that deletes unreferenced S3 objects.
  - Warming the cache after a commit.
  - Running a reference solution against each new version to catch wrong expected outputs (needs a reference-solution field on questions).

## 4. API contract

Every endpoint:

- lives under `/codingPlatform/:orgId/questions/:questionId`;
- needs `Authorization: Bearer <JWT>` and role `admin`, `instructor` or `ops`, like `create-question`;
- is org-checked twice: the guard checks `:orgId` against the user, and the service checks that the question belongs to `:orgId`.

The existing CORS setup reflects whatever headers the browser asks for, so `Content-Encoding` and `X-Content-SHA256` need no change.

Responses use the existing envelope. Errors add `errorCode` and, where useful, `details`:

```json
{ "message": "Upload session created", "code": 201, "isSuccess": true, "data": { } }
{ "message": "07.in: invalid JSON at line 1203, column 5", "code": 422, "isSuccess": false,
  "errorCode": "INVALID_JSON", "details": { "fileName": "07.in", "line": 1203, "column": 5 } }
```

Retry rule for clients: retry network errors, 408, 429 and 5xx. Never retry any other 4xx; show its message next to the file.

### Create an upload session

`POST /codingPlatform/:orgId/questions/:questionId/test-uploads`

```json
{
  "inputs": [
    { "name": "studentInfo", "type": "jsonType" },
    { "name": "age", "type": "int" }
  ],
  "output": "int",
  "testCount": 20,
  "startFrom": "active",
  "baseVersion": 3
}
```

- `inputs`: the function parameters in order, each with a name (letters, digits and `_`, not starting with a digit; at most 20 parameters) and a data type from the list in section 3.2. Every `.in` file is checked against these types.
- `output`: the output data type. Every `.out` file is checked against it.
- `testCount`: how many tests will be uploaded (1 to 200). Uploading a test beyond it is refused, and the commit needs exactly that many.
- If the question has inline tests, `inputs` and `output` must match them exactly (409 `SIGNATURE_MISMATCH`, with `details.expected`).

- `startFrom`:
  - `"active"` pre-fills the session with the current version's files, for editing a few tests.
  - `"empty"` starts blank, to replace all tests.
  - Default: `"active"` if a version exists.
- `baseVersion`: the version the admin is looking at (`null` if none). It is checked again at commit.

`201`:

```json
{
  "data": {
    "uploadId": "2f6c1d9e-5b7a-4c1e-9a54-0d3f6e1b8c21",
    "baseVersion": 3,
    "expiresAt": "2026-12-01T10:00:00.000Z",
    "signature": {
      "inputs": [
        { "name": "studentInfo", "type": "jsonType" },
        { "name": "age", "type": "int" }
      ],
      "output": "int"
    },
    "testCount": 20,
    "limits": {
      "maxRawFileBytes": 16777216,
      "maxInBytes": 5242880,
      "maxOutBytes": 1048576,
      "maxTests": 200,
      "maxTotalBytes": 31457280,
      "fileNamePattern": "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\\.(in|out)$"
    },
    "files": {
      "01.in": {
        "bytes": 131072,
        "sha256": "9b1f…",
        "preview": "[{\"name\":\"prem\",\"age\":45}…"
      }
    }
  }
}
```

Errors:

- 404 `QUESTION_NOT_FOUND`;
- 409 `VERSION_CONFLICT` (with `details.currentVersion`);
- 409 `SIGNATURE_MISMATCH` (differs from the inline tests);
- 409 `SIGNATURE_CHANGED` (`startFrom: "active"` with parameters different from the current version; use `"empty"` to replace all tests with new parameters);
- 422 `INVALID_SIGNATURE` (bad names, duplicates, unsupported types; `details.problems` lists them);
- 422 `INVALID_TEST_COUNT`.

### Upload one file

`PUT /codingPlatform/:orgId/questions/:questionId/test-uploads/:uploadId/files/:fileName`

| Header             | Value                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `Content-Type`     | `application/octet-stream`                                                                                         |
| `Content-Encoding` | `gzip` (or `deflate`); omit it for an uncompressed body                                                            |
| `X-Content-SHA256` | Optional: hex SHA-256 of the original file, before compression. The server verifies it and stores it for resuming. |

The body is the file's bytes, compressed. Uploading the same name again replaces the file.

`200`:

```json
{
  "data": {
    "fileName": "07.in",
    "test": "07",
    "kind": "in",
    "rawBytes": 215040,
    "bytes": 131072,
    "sha256": "9b1f…",
    "rawSha256": "e3a0…",
    "preview": "[{\"id\":1,\"name\":\"user12\",\"score\":40},{\"id\":2,…",
    "warnings": ["CRLF_CONVERTED", "JSON_COMPACTED"],
    "replaced": false
  }
}
```

### Remove one file

`DELETE …/test-uploads/:uploadId/files/:fileName` → `200 { "data": { "fileName": "07.in", "removed": true } }`. Errors: 404 `FILE_NOT_FOUND`, 409 `UPLOAD_CLOSED`.

### Read a session (for resuming)

`GET …/test-uploads/:uploadId` → `200` with:

- `uploadId`;
- `status`: `open`, `committed` or `expired`;
- `baseVersion` and `expiresAt`;
- `signature`, `testCount`, and `testsUploaded` (how many tests have at least one file so far);
- `files`: the same entries as above, plus `uploadedAt`;
- `committedVersion`.

### Commit

`POST …/test-uploads/:uploadId/commit`

```json
{ "baseVersion": 3 }
```

`201`. Committing the same session again returns `200` with the same body:

```json
{
  "data": {
    "version": 4,
    "testSetId": 812,
    "previousVersion": 3,
    "testCount": 20,
    "totalBytes": 2621440,
    "tests": [{ "name": "01", "inBytes": 131072, "outBytes": 12 }]
  }
}
```

Errors:

- 409 `VERSION_CONFLICT`, `SIGNATURE_CHANGED`, or `UPLOAD_CLOSED` (the session expired);
- 422 `UNPAIRED_FILES` (with `details.missing`, e.g. `["07.out"]`);
- 422 `DUPLICATE_NAME` (two names that differ only in case);
- 422 `NO_TESTS`, `TOO_MANY_TESTS` or `TOTAL_TOO_LARGE`.

### Read the active version (admin edit page)

`GET /codingPlatform/:orgId/questions/:questionId/test-sets/active` → `200`, with `data: null` or:

```json
{
  "data": {
    "version": 4,
    "testSetId": 812,
    "createdAt": "…",
    "createdBy": 77,
    "testCount": 20,
    "totalBytes": 2621440,
    "tests": [
      {
        "name": "01",
        "in": { "bytes": 131072, "preview": "…" },
        "out": { "bytes": 12, "preview": "42" }
      }
    ]
  }
}
```

Later: `GET …/test-sets/:version/files/:fileName/url` returns a signed S3 URL to download one file.

### Changes to existing endpoints

- `get-coding-question`, chapter and assessment responses keep the inline tests as they are and add `hiddenTestCount`. They carry no uploaded content.
- In Run and Submit responses, uploaded tests appear as `{ "name": "07", "hidden": true, "status": "Accepted", "time": "0.21", "memory": 10240 }`.

### Error codes

| `errorCode`                                                | HTTP | When                                                                                           |
| ---------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------- |
| `INVALID_FILE_NAME`                                        | 400  | The name doesn't match the pattern                                                             |
| `BAD_COMPRESSION`                                          | 400  | The body isn't valid gzip or deflate                                                           |
| `CHECKSUM_MISMATCH`                                        | 400  | `X-Content-SHA256` doesn't match the unzipped bytes                                            |
| `QUESTION_NOT_FOUND`, `UPLOAD_NOT_FOUND`, `FILE_NOT_FOUND` | 404  |                                                                                                |
| `VERSION_CONFLICT`                                         | 409  | Someone committed after `baseVersion`                                                          |
| `SIGNATURE_CHANGED`                                        | 409  | The question's parameters changed after the session started                                    |
| `UPLOAD_CLOSED`                                            | 409  | The session was committed or has expired                                                       |
| `FILE_TOO_LARGE`                                           | 413  | More than 16 MB after unzipping                                                                |
| `UNSUPPORTED_ENCODING`                                     | 415  | A `Content-Encoding` other than gzip or deflate                                                |
| `UNSUPPORTED_MEDIA_TYPE`                                   | 415  | `Content-Type` isn't `application/octet-stream`                                                |
| `NOT_UTF8`                                                 | 422  | Not valid UTF-8                                                                                |
| `INVALID_JSON`                                             | 422  | A JSON value doesn't parse (`details.line`, `details.column`)                                  |
| `WRONG_VALUE_COUNT`                                        | 422  | The `.in` file has fewer or more values than the question has parameters                       |
| `BAD_VALUE`                                                | 422  | For example, an `int` parameter that isn't an integer (`details.parameter`, `details.line`)    |
| `IN_TOO_LARGE`, `OUT_TOO_LARGE`                            | 422  | Canonical size above 5 MB or 1 MB                                                              |
| `TOO_MANY_TESTS`, `TOTAL_TOO_LARGE`                        | 422  | More tests than `testCount` (or 200), or more bytes than allowed                               |
| `UNPAIRED_FILES`, `DUPLICATE_NAME`, `NO_TESTS`             | 422  | Commit checks                                                                                  |
| `TEST_COUNT_MISMATCH`                                      | 422  | At commit: the number of tests differs from `testCount` (`details.expected`, `details.found`)  |
| `INVALID_SIGNATURE`                                        | 422  | The declared parameters are invalid: names, duplicates, unsupported types (`details.problems`) |
| `INVALID_TEST_COUNT`                                       | 422  | `testCount` is not a whole number from 1 to 200                                                |
| `SIGNATURE_MISMATCH`                                       | 409  | The declared parameters differ from the question's inline tests (`details.expected`)           |

## 5. Validation: during upload vs at commit

**During upload** (one file, bytes in hand):

1. The name matches the pattern.
2. The encoding is gzip, deflate or none, and the unzipped size is at most 16 MB.
3. `X-Content-SHA256` matches, if it was sent.
4. The text is strict UTF-8.
5. The BOM is removed, and CRLF/CR become LF.
6. The canonical form is built from the declared signature. JSON values must parse (errors give line and column), the value count must be right, and every value must match its declared type (input and output).
7. No more distinct tests than the declared `testCount`.
8. Canonical `.in` is at most 5 MB, and `.out` at most 1 MB.
9. Early check of the session's total size.
10. Store the object (an idempotent PUT to its hash key), then record the entry.

**At commit** (metadata only; no file is read again):

1. The session is open and not expired.
2. `baseVersion` equals the current version.
3. If the question has inline tests, they still match the session's signature.
4. Every `.in` has a `.out` and every `.out` an `.in`, and no two names differ only in case.
5. There are exactly `testCount` tests (at most 200).
6. Per-test and total sizes. These checks are the authoritative ones, because the checks during upload can race.
7. In one short transaction: insert the version, move the pointer and close the session.

The per-file checks happen during upload because that's the only moment the server holds the bytes; checking them at commit would mean downloading every file back from S3. The commit re-checks everything that depends on more than one file.

## 6. Frontend guide

### 6.1 Picking files

- Offer two inputs: one for files (`<input type="file" multiple accept=".in,.out">`) and one for a folder (`<input type="file" webkitdirectory>`, supported by current Chrome, Edge, Firefox and Safari). Drag-and-drop is optional.
- Pair by name: `01.in` with `01.out`. Use `file.name`, not the folder path. List files with other extensions as ignored (`.DS_Store`, for example).
- Before uploading, flag bad names, duplicates and unpaired files. Keep the upload button disabled until they're fixed.
- Sort naturally: `a.localeCompare(b, undefined, { numeric: true })`.
- Before uploading, let the admin pick each parameter's name and data type and the output data type (the list in section 3.2), and take the number of tests from the paired files. Show the expected `.in` layout from them. For example: "each .in holds: studentInfo (JSON), then age (int)".

### 6.2 Showing them without lag

- Never read a whole file to display it, and never put file text in state or in a textarea.
- Keep the `File` objects in a `Map` outside reactive state (in React, `useRef(new Map())`). State holds only `{ name, inSize, outSize, status, progress, message, warnings }`.
- Show a preview on demand: put `file.slice(0, 2048).text()` into a `<pre>` with a maximum height and scrolling.
- 200 rows render fine as a plain list; virtualize only above about 1,000.
- Put file names in the page with `textContent`, never `innerHTML`: they are user input.

### 6.3 Uploading

1. **Save the question first** with the existing endpoint; inline tests are optional (`testCases` can be left out). That gives you the `questionId`.
2. **Create a session** with the declared types and count: `{ inputs: [{ name, type }], output, testCount }`. Add `startFrom: "empty"` to replace all tests, or `"active"` to edit a few. If the question has inline tests, the types must match them.
3. **Upload each file** with `PUT` as raw bytes (not JSON, not base64, not multipart), with `Content-Type: application/octet-stream` and `Content-Encoding: gzip`.
   - Compress with `CompressionStream('gzip')` (Chrome/Edge 80+, Firefox 113+, Safari 16.4+). Where it's missing, send the file uncompressed; the server accepts both.
   - Send `X-Content-SHA256` (SHA-256 of the original file, computed with `crypto.subtle`, which needs HTTPS) so the upload can be resumed.
   - Run 4 uploads at a time.
   - Show progress per file with `XMLHttpRequest`'s `upload.onprogress`, because `fetch` can't report upload progress. Overall progress = finished files / all files.
   - Retry up to 4 times on network errors, 408, 429 and 5xx, with exponential backoff and jitter. A `PUT` with the same name is safe to repeat.
4. **Commit** only when every file succeeded, sending `baseVersion`. Show 409 `VERSION_CONFLICT` as "Someone else changed these tests. Reload."
5. **Cancel** by aborting the requests. The session expires on its own.
6. **Resume** (optional): keep the `uploadId`, e.g. in `sessionStorage` per question. After a reload, `GET` the session and skip files whose `rawSha256` matches.

### 6.4 When a textarea is still fine

Textareas are still fine for the inline tests: hand-typed examples up to about 20 KB per value (a few hundred lines) and about 200 KB per question. These are the tests students see. When a value grows past that, for example on paste, suggest saving it as an uploaded test instead.

### 6.5 Example code (plain JavaScript)

```js
// test-upload.js: no dependencies.
// Pairs .in/.out files, lists them without reading them, uploads each one
// gzipped (4 at a time, with progress and retries), then commits a version.

const NAME_RE = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.(in|out)$/;
const PARALLEL = 4;
const MAX_TRIES = 4;

/** Group picked files into tests. Reads only names and sizes. */
export function pairTestFiles(fileList) {
  const byName = new Map();
  const errors = [];
  const ignored = [];
  for (const file of fileList) {
    if (!/\.(in|out)$/i.test(file.name)) {
      ignored.push(file.name);
      continue;
    }
    const match = NAME_RE.exec(file.name);
    if (!match) {
      errors.push({
        fileName: file.name,
        message: 'Use names like 01.in / 01.out (letters, digits, _ or -)',
      });
      continue;
    }
    const [, name, kind] = match;
    const test = byName.get(name) ?? { name, in: null, out: null };
    if (test[kind]) {
      errors.push({
        fileName: file.name,
        message: `Test ${name} has two .${kind} files`,
      });
      continue;
    }
    test[kind] = file;
    byName.set(name, test);
  }
  const tests = [...byName.values()].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
  const byLowerName = new Map(); // the server rejects names that differ only in case
  for (const t of tests) {
    if (!t.in)
      errors.push({
        fileName: `${t.name}.out`,
        message: `${t.name}.in is missing`,
      });
    if (!t.out)
      errors.push({
        fileName: `${t.name}.in`,
        message: `${t.name}.out is missing`,
      });
    const other = byLowerName.get(t.name.toLowerCase());
    if (other)
      errors.push({
        fileName: t.name,
        message: `Test names ${other} and ${t.name} differ only in case`,
      });
    else byLowerName.set(t.name.toLowerCase(), t.name);
  }
  return { tests, errors, ignored };
}

/** One row per test: name, .in size, .out size, preview button. */
export function renderTests(tbody, tests, onPreview) {
  tbody.replaceChildren(
    ...tests.map((test) => {
      const row = document.createElement('tr');
      const nameCell = document.createElement('td');
      nameCell.textContent = test.name; // file names are user input: never innerHTML
      row.append(nameCell, fileCell(test.in), fileCell(test.out));
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Preview';
      button.addEventListener('click', () => onPreview(test));
      const actions = document.createElement('td');
      actions.append(button);
      row.append(actions);
      return row;
    }),
  );
}

function fileCell(file) {
  const cell = document.createElement('td');
  cell.dataset.file = file?.name ?? '';
  cell.dataset.size = formatSize(file?.size);
  cell.textContent = cell.dataset.size;
  return cell;
}

/** Show an upload state in the file's cell. */
export function showFileState(tbody, fileName, state) {
  const cell = [...tbody.querySelectorAll('td[data-file]')].find(
    (c) => c.dataset.file === fileName,
  );
  if (!cell) return;
  const label =
    state.status === 'uploading'
      ? `${Math.round((state.progress ?? 0) * 100)}%`
      : state.status === 'done'
        ? state.warnings?.length
          ? `✓ ${state.warnings.join(', ')}`
          : '✓'
        : `✗ ${state.message}`;
  cell.textContent = `${cell.dataset.size} · ${label}`;
}

/** First 2 KB of a file, for a <pre>. Never reads the whole file. */
export async function previewFile(file, maxBytes = 2048) {
  const head = await file.slice(0, maxBytes).text();
  return file.size > maxBytes
    ? `${head}\n… (${formatSize(file.size)} in total)`
    : head;
}

export function formatSize(bytes) {
  if (bytes == null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Replace all uploaded tests of a question: new session (declaring the
 * parameter types, output type and number of tests), upload every file, commit.
 * signature = { inputs: [{ name: 'nums', type: 'arrayOfnum' }, ...], output: 'int' }
 * Returns { version } on success, or { root, uploadId, failed } when some files
 * failed (call uploadFiles with just those, then commitUpload).
 */
export async function uploadAndCommit({
  apiBase,
  token,
  orgId,
  questionId,
  tests,
  signature,
  baseVersion = null,
  onFile = () => {},
  signal,
}) {
  const root = `${apiBase}/codingPlatform/${orgId}/questions/${questionId}/test-uploads`;
  const session = await api(
    'POST',
    root,
    token,
    {
      inputs: signature.inputs,
      output: signature.output,
      testCount: tests.length,
      startFrom: 'empty',
      baseVersion,
    },
    signal,
  );
  const files = tests.flatMap((t) => [t.in, t.out]);
  const failed = await uploadFiles({
    root,
    uploadId: session.uploadId,
    token,
    files,
    onFile,
    signal,
  });
  if (failed.length) return { root, uploadId: session.uploadId, failed };
  const version = await commitUpload({
    root,
    uploadId: session.uploadId,
    token,
    baseVersion,
    signal,
  });
  return { version };
}

/** Upload files, 4 at a time. Returns the names of the files that failed. */
export async function uploadFiles({
  root,
  uploadId,
  token,
  files,
  onFile = () => {},
  signal,
}) {
  const failed = [];
  await pool(files, PARALLEL, async (file) => {
    onFile(file.name, { status: 'uploading', progress: 0 });
    try {
      const url = `${root}/${uploadId}/files/${encodeURIComponent(file.name)}`;
      const meta = await uploadOne(
        url,
        token,
        file,
        (progress) => onFile(file.name, { status: 'uploading', progress }),
        signal,
      );
      onFile(file.name, {
        status: 'done',
        progress: 1,
        warnings: meta?.warnings,
      });
    } catch (err) {
      failed.push(file.name);
      onFile(file.name, {
        status: 'error',
        message: err.message,
        errorCode: err.errorCode,
      });
    }
  });
  return failed;
}

export function commitUpload({
  root,
  uploadId,
  token,
  baseVersion = null,
  signal,
}) {
  return api(
    'POST',
    `${root}/${uploadId}/commit`,
    token,
    { baseVersion },
    signal,
  );
}

/** After a reload: which files still need uploading into an open session. */
export async function filesStillNeeded({ root, uploadId, token, files }) {
  const session = await api('GET', `${root}/${uploadId}`, token);
  if (session.status !== 'open') return null; // committed or expired: start a new session
  const needed = [];
  for (const file of files) {
    const onServer = session.files[file.name];
    if (!onServer || onServer.rawSha256 !== (await sha256Hex(file)))
      needed.push(file);
  }
  return needed;
}

async function uploadOne(url, token, file, onProgress, signal) {
  const sha256 = await sha256Hex(file); // of the original, uncompressed bytes
  const { body, encoding } = await gzip(file);
  for (let attempt = 1; ; attempt++) {
    try {
      return await put(url, token, body, encoding, sha256, onProgress, signal);
    } catch (err) {
      const retryable =
        err.status === 0 ||
        err.status === 408 ||
        err.status === 429 ||
        err.status >= 500;
      if (!retryable || attempt === MAX_TRIES || signal?.aborted) throw err;
      await sleep(Math.min(8000, 500 * 2 ** attempt) * (0.5 + Math.random()));
    }
  }
}

async function gzip(file) {
  if (typeof CompressionStream === 'undefined')
    return { body: file, encoding: null };
  const stream = file.stream().pipeThrough(new CompressionStream('gzip'));
  return { body: await new Response(stream).blob(), encoding: 'gzip' };
}

async function sha256Hex(file) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    await file.arrayBuffer(),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

// XMLHttpRequest, because fetch can't report upload progress.
function put(url, token, body, encoding, sha256, onProgress, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(httpError(0, { message: 'Cancelled' }));
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.responseType = 'json';
    xhr.timeout = 120000;
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (encoding) xhr.setRequestHeader('Content-Encoding', encoding);
    xhr.setRequestHeader('X-Content-SHA256', sha256);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve(xhr.response?.data)
        : reject(httpError(xhr.status, xhr.response));
    xhr.onerror = () => reject(httpError(0, null));
    xhr.ontimeout = () => reject(httpError(0, null));
    xhr.onabort = () => reject(httpError(0, { message: 'Cancelled' }));
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(body);
  });
}

async function api(method, url, token, body, signal) {
  const response = await fetch(url, {
    method,
    signal,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json().catch(() => null);
  if (!response.ok) throw httpError(response.status, json);
  return json?.data;
}

function httpError(status, json) {
  const err = new Error(
    json?.message || (status ? `HTTP ${status}` : 'Network error'),
  );
  err.status = status;
  err.errorCode = json?.errorCode;
  err.details = json?.details;
  return err;
}

async function pool(items, limit, worker) {
  let next = 0;
  const run = async () => {
    while (next < items.length) await worker(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
```

Wiring it to a page:

```html
<input id="pick-files" type="file" multiple accept=".in,.out" />
<input id="pick-folder" type="file" webkitdirectory />
<ul id="problems"></ul>
<table>
  <tbody id="tests"></tbody>
</table>
<pre id="preview" style="max-height: 300px; overflow: auto"></pre>
<button id="upload" disabled>Upload tests</button>

<script type="module">
  import {
    pairTestFiles,
    renderTests,
    previewFile,
    showFileState,
    uploadAndCommit,
  } from './test-upload.js';

  const tbody = document.querySelector('#tests');
  let picked = { tests: [], errors: [], ignored: [] };

  function onPick(event) {
    picked = pairTestFiles(event.target.files);
    renderTests(tbody, picked.tests, async (test) => {
      document.querySelector('#preview').textContent = await previewFile(
        test.in,
      );
    });
    document.querySelector('#problems').replaceChildren(
      ...picked.errors.map((e) =>
        Object.assign(document.createElement('li'), {
          textContent: `${e.fileName}: ${e.message}`,
        }),
      ),
    );
    document.querySelector('#upload').disabled =
      picked.errors.length > 0 || picked.tests.length === 0;
  }
  document.querySelector('#pick-files').addEventListener('change', onPick);
  document.querySelector('#pick-folder').addEventListener('change', onPick);

  document.querySelector('#upload').addEventListener('click', async () => {
    const result = await uploadAndCommit({
      apiBase: API_BASE_URL,
      token: getToken(),
      orgId,
      questionId, // from your app
      tests: picked.tests,
      signature: chosenSignature, // the types the admin picked
      baseVersion: currentVersion, // from GET …/test-sets/active
      onFile: (fileName, state) => showFileState(tbody, fileName, state),
    });
    // result.version: show "Version 4 saved". result.failed: offer "Retry failed files".
  });
</script>
```

### 6.6 Notes for React

```js
// Files stay out of state; state holds only what the table shows.
const filesRef = useRef(new Map()); // test name -> { name, in: File, out: File }
const [rows, setRows] = useState([]); // [{ name, inSize, outSize, inState, outState }]

function onPick(event) {
  const { tests, errors } = pairTestFiles(event.target.files);
  filesRef.current = new Map(tests.map((t) => [t.name, t]));
  setRows(
    tests.map((t) => ({
      name: t.name,
      inSize: t.in?.size,
      outSize: t.out?.size,
    })),
  );
  setErrors(errors);
}
```

- In `onFile`, update only the affected row. Gzipped files produce few progress events; if you upload big uncompressed files, throttle progress updates to about 10 per second.
- In Next.js this code must run on the client (`'use client'`).

## 7. What to build now and what can wait

Phases 0 and 1 below are built (section 10). One difference from item 4: inline (visible) results keep their input and expected output, cut to 8 KB, so the current result screens still work. Only uploaded tests return no data.

**Phase 0: fix the judge (no schema change; helps today's questions):**

1. Batches by count and size.
2. Poll status fields only.
3. Fetch outputs only for failed inline tests.
4. Cut returned and stored stdout/stderr to 8 KB, and stop returning stdin and expected output.

**Phase 1: uploaded tests:** 5. Migration: two tables, three columns. 6. S3 store for test files (content-hash keys, gzipped). 7. Upload-session endpoints, with the raw parser and per-file cleaning. 8. Commit endpoint, with versions. 9. The judge reads the active version through the cache; per-test results carry `test_set_id` and `test_name`. 10. Hide uploaded tests from student responses, and add the admin endpoint for the active version. 11. Daily cleanup of expired sessions.

**Can wait:**

- Presigned uploads and zip input.
- Resume in the UI (the API already supports it).
- A disk cache.
- Cleanup of unreferenced S3 objects.
- Rollback.
- Reference-solution checks.
- Full-program questions.
- Raising the output limit to 4 MB (needs `GET /config_info`).
- Self-hosted Judge0 (needed only above ~30 MB per question).

## 8. Other issues found along the way

These aren't part of this change, but are worth fixing:

- `add-test-case/:question_id` and `delete-testcase/:id` have no `orgId`, so the org guard skips them: an admin of one org can change another org's tests.
- One `pg.Client` for the whole app serializes every query, and lets one request's transaction absorb other requests' queries. A `pg.Pool` fixes both; Drizzle runs a pool's transactions on a dedicated connection. (Done since, with the Mentorship work: `src/db/index.ts` uses a pool.)
- `get-coding-question` has no role check and returns every expected output.
- The `verify` hook in `main.ts` copies every JSON body into a string, though only the Zoom webhook needs it.

## 9. Decisions

Taken (the recommendations):

1. Run and Submit both execute every test, inline and uploaded. Students see pass/fail for each, so they know before submitting that one fails; Submit runs everything again.
2. Uploaded tests are hidden: students see only pass/fail, time and memory for them.
3. The total cap is 30 MB per question (`TEST_UPLOAD_MAX_TOTAL_MB`), to raise once Judge0 is self-hosted.

Still to check (infrastructure, not code):

- nginx `client_max_body_size` on dev, stage and production: the limit in effect is nginx's default, so every request above 1 MB is refused. Set it to 20 MB ("Deploying", step 4).
- The Judge0 plan allows 2,000 submissions a day, and each test counts as one submission. Run and Submit each cost one submission per test (inline plus uploaded). With 20 tests per question, that's 100 Runs and Submits a day across all students, so the plan will need to grow with the number of students. Once a batch fails to compile, no further batches are sent.
- A further saving, not built: reuse the results when a student submits exactly the code they just ran.

## 10. What was built

### Deploying

1. **Before** deploying the code, apply `drizzle/migrations/0050_coding_test_sets.sql`, then `drizzle/migrations/0051_test_case_results_keep.sql`. Both only add tables and nullable columns, change no row, and are safe to run twice. Without 0050, every query that reads all columns of `zuvy_coding_questions` fails; without 0051 (`std_in` and `expected_output` on `zuvy_test_cases_submission`), Submit and the submission history fail. The last statement of 0051 prints `ready_for_new_code`: deploy only when it says `true`. Run the migrations as the app's database user, with `search_path` set to the app's schema and nothing else (`SET search_path TO main;`, or `stage_template` where `ENV_NOTE` says so); the check prints the schema it changed, and says `false` if the new tables ended up in another schema. It covers these two files only, not the other migrations of the same release.
2. Nothing in `.env` is required. Uploaded files use the existing `S3_BUCKET_NAME`, `S3_REGION` (default `ap-south-1`), `S3_ACCESS_KEY_ID` and `S3_SECRET_KEY_ACCESS`, and the judge keeps using `RAPID_BASE_URL`, `RAPID_API_KEY` and `RAPID_HOST`.
3. Optional settings (defaults in brackets): `TEST_UPLOAD_MAX_FILE_MB` (16), `TEST_UPLOAD_MAX_IN_MB` (5), `TEST_UPLOAD_MAX_OUT_MB` (1), `TEST_UPLOAD_MAX_TESTS` (200), `TEST_UPLOAD_MAX_TOTAL_MB` (30), `TEST_UPLOAD_SESSION_HOURS` (24), `TEST_CACHE_MAX_MB` (256), `TEST_DISK_CACHE_MB` (1024; 0 = off), `TEST_DISK_CACHE_DIR` (the system temp folder + `/zuvy-test-files`), `JUDGE0_MAX_BATCH_SIZE` (otherwise read once from `GET /config_info`, falling back to 20), `JUDGE0_MAX_BATCH_MB` (8), `JUDGE0_PARALLEL_BATCHES` (2), `JUDGE0_MAX_WAIT_SECONDS` (60: how long a Run or Submit waits for each batch of up to 20 tests before answering "Code execution timed out"; it was 15 s, which turned slow code into that error where the code before the uploads waited for the judge's verdict. A Run or Submit can then take a minute or more: if nginx or the load balancer cuts requests at 60 s, their default, raise that limit or lower this setting, or the student gets a 504 instead of the answer).
4. Set nginx `client_max_body_size` to 20 MB: add `client_max_body_size 20m;` to the API's `server` block, then run `sudo nginx -t && sudo systemctl reload nginx`. Without it nginx uses its default of 1 MB and answers 413 itself, with no CORS headers, so the browser shows only a failed request. An upload whose gzipped size is above 1 MB then fails (a 5 MB file of numbers gzips to about 1.1 MB, a 4 MB one to about 0.9 MB), and so does any JSON request above 1 MB.
5. **After** the code is deployed, apply `drizzle/migrations/0059_test_case_results_set_null.sql` (numbered after the other migrations, so it is not run with the pre-deploy ones), in autocommit mode (psql's default), with the same user and `search_path`. It changes the `testcast_id` key of `zuvy_test_cases_submission` from `ON DELETE CASCADE` to `ON DELETE SET NULL` in three short steps that don't block the app. It drops the old key only once the new one is in place, and can be run again if a step fails; its last statement shows the result (one row, `SET NULL`, `validated = true`). It comes after the deploy because only the new code gives a result whose test case was deleted a stand-in `testCases`: older code returns `null` there, and the submission pages of the frontend fail on that. Until it is applied, deleting or replacing a test case still deletes the students' results for it, as it always did. Do not run `npm run migration:push` on production: `drizzle/schema.ts` already describes this key as `SET NULL`, so a push would change it at once, before the code, by dropping the key and adding it again under a lock.
6. Going back to older code: before step 5 it is safe while no question has uploaded tests (older code would judge such a question on its inline tests only). After step 5 it is not: for every result whose test case was deleted or replaced since, older code returns `testCases: null` and the submission pages fail, and putting the old key back does not undo that. So apply step 5 once the new code has proven itself.

### Code

| File                                                                | What it does                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/controller/codingPlatform/judge0.ts`                           | Batches by count and size, polls status only, stops after a compilation error, fetches output only for failed visible tests, cuts output to 8 KB                                                                                                                                                                     |
| `src/controller/codingPlatform/test-files/test-files.format.ts`     | File names, UTF-8/BOM/CRLF cleanup, canonical `.in`/`.out` (JSON errors with line and column), Java form, pairing and commit checks                                                                                                                                                                                  |
| `src/controller/codingPlatform/test-files/test-files.service.ts`    | Upload sessions, per-file upload, commit into versions, active version, judge-time loading through the cache, signature guard                                                                                                                                                                                        |
| `src/controller/codingPlatform/test-files/test-files.repository.ts` | Database access (metadata only), `attachHiddenTestCounts` for student responses                                                                                                                                                                                                                                      |
| `src/controller/codingPlatform/test-files/test-files.store.ts`      | S3 objects `coding-tests/blobs/<sha256>.gz`, hash checked on read                                                                                                                                                                                                                                                    |
| `src/controller/codingPlatform/test-files/test-files.cache.ts`      | Memory cache bounded by bytes, one shared load per missing file                                                                                                                                                                                                                                                      |
| `src/controller/codingPlatform/test-files/raw-body.middleware.ts`   | Raw, gzip-aware body for the upload route; 16 MB unzipped limit                                                                                                                                                                                                                                                      |
| `src/controller/codingPlatform/test-files/test-files.job.ts`        | Daily 3:30 AM (India time) cleanup of expired sessions                                                                                                                                                                                                                                                               |
| `codingPlatform.controller.ts`                                      | The six endpoints of section 4, in the existing controller                                                                                                                                                                                                                                                           |
| `codingPlatform.service.ts`                                         | Judge uses the above; Run and Submit both add the active version's tests; questions without inline tests (create, update, starter code from the uploaded signature); `hiddenTestCount`, C++ decimal hints and a background prefetch in `get-coding-question`; add, update and delete refuse a signature change (409) |
| `content.service.ts`                                                | `hiddenTestCount` on the chapter, assessment and admin question-list responses                                                                                                                                                                                                                                       |

### Response changes the frontend should handle

- **Run and Submit:** `data` lists the inline results as before, then one entry per uploaded test: `{ name, testName, hidden: true, status, time, memory }` (Submit adds `submissionId`; a compilation error adds `compileOutput`). A question with no inline tests returns only such entries.
- **Create question:** `testCases` may be left out (all tests uploaded later). **Update question:** `testCases` left out keeps the inline tests as they are. Sent, they replace the inline tests: at least 2, unless the question has uploaded tests, in which case any number (even an empty list) is allowed. **Delete test case:** below 2 is allowed once the question has uploaded tests.
- **`get-coding-question`:** `templates` is `null` for a question with no tests yet. With uploaded tests only, the starter code comes from the declared signature.
- **Submission history** (`/submissions/questionId/:id`, `/testcases/submission/:id`): rows for uploaded tests have `testcastId: null`, `testSetId`, `testName` and `hidden: true`, and in `/submissions/questionId/:id` also `testCases: null`. (The rows of `/testcases/submission/:id` never had a `testCases` field; the question's current test cases are in `questionDetail.testCases`.)
- **Question responses** (`get-coding-question`, chapter, assessment, `allCodingQuestions`) add `hiddenTestCount`. `get-coding-question` also carries `activeTestSetId`.
- **Inline results** keep their fields. `stdIn`, `expectedOutput`, `stdout` and `stderr` are cut to 8 KB. For an accepted test, `stdout` shows the expected output, since Judge0 found them equal and its stdout is no longer downloaded.
- **Add / update / delete test case, update question:** when the question has uploaded tests, **every** inline test must use the uploaded tests' parameters and output type (409 otherwise), and on add and update every inline value must fit its type by the rules uploaded files follow (400 otherwise; the message names the test case and the value). Starting an upload checks the declared types against every inline test too. Questions without uploaded tests are not checked.
- **Results survive edits** (migrations 0051 and 0059): Submit stores each inline test's `stdIn` and `expectedOutput` (cut to 8 KB) with its result, and deleting or replacing a test case no longer deletes students' results for it. In the submission history, show a row's own `stdIn` / `expectedOutput` when they are set; In `/submissions/questionId/:id`, `testCases` holds the test case as it is today. Once the test case was deleted, `testcastId` is `null` and `testCases` is a stand-in built from the result, never `null`: `{ id: null, inputs: [{ parameterName: 'input', parameterType: 'str', parameterValue: <stdIn> }], expectedOutput: { parameterType: 'str', parameterValue: <expectedOutput> } }` (no inputs and an empty expected output for a result stored before the migration). `stdIn` and `expectedOutput` are `null` for uploaded tests and for results stored before the migration. The rows come in the order they were judged.

### Tests

- Unit tests in `src/controller/codingPlatform/**/*.spec.ts`: format, cache, Judge0 batching, service, middleware, and the controller routes with the real middleware.
- An end-to-end test of migration 0050, the repository and the services on an in-memory Postgres (PGlite) with fake S3 and Judge0. It was run outside the repo; no shared database was used. Migrations 0051 and 0059 (every starting state of the key, reruns, a failed first step) and the submission history after test cases are deleted were checked the same way.
