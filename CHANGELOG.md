# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/),
and before 1.0 a minor version may change the interface.

## 0.1.14 — 2026-12-31

### Changed

- The error for a missing input file names the shortest way out first. Operation → Run and Preset → Run set to Binary File
  say to set Input to Image URL, which starts on an example photo that works right away. An item that has its file under
  another name is told which name to put in Binary Property. Asset → Upload still says which node to put before it.
- The read that reports which of the node's own checks stopped an execution (`GET /api/v1/ops`, since 0.1.12) now also
  says what the node was set to: `X-ImageStep-Node-Settings: version=1.1; resource=op; operation=remove_bg;
  inputMode=binary`. These are the node version and the choices made in the Resource, Operation, Op and Input dropdowns;
  a preset is reported as `preset`, without its name or ID. A value that is not one of the node's own choices is left out.
  What you typed into a field, file names and prompts are still not sent. ImageStep's usage log keeps the four values.
- The ImageStep entry in the editor's node panel says what the node does with images. n8n shows one entry for the node and
  its trigger, with the trigger's description, which spoke only of finished jobs.

### Removed

- The `render_template` op. The API dropped template rendering on 2027-01-01, earlier than the 2027-04-15 it had been
  announced for, and nothing replaces it: https://imagestep.dev/docs/changelog#2027-01-01-render-template. A workflow that
  still names the op gets the API's error. Job → Get still reads the render jobs an account has.

## 0.1.13 — 2026-12-29

### Added

- Input has a fourth choice, **Image URL**: the address of one image on the web, on Operation → Run and Preset → Run.
  ImageStep fetches it; nothing is downloaded into n8n. An op that runs synchronously hands the result straight back and
  stores nothing. Any other op, and a preset, fetches the image into an asset first, as Asset → Upload From URL does, and
  runs as a job on it. An address ImageStep cannot use is the item's error, with the API's code. Dry Run prices one image
  and fetches nothing.

### Changed

- With Store Result off, an op or a preset that runs as a job now outputs its images: one item per output, with the file
  in the binary property `data`. Nothing is published; the file is fetched with your key. It used to output one item with
  asset IDs only, so the picture from a new node's first run was nowhere to be seen in n8n. A file that cannot be fetched
  does not fail the item: it keeps the asset ID and has the reason in `downloadError`. For the asset IDs alone, turn
  Store Result on and Publish Outputs off.
- A new node's Operation → Run starts on Image URL with an example photo filled in, so executing it untouched after a
  Manual Trigger removes the background of that photo. It used to start on Binary File and stop, because a Manual Trigger
  outputs no file. While the field still holds the example, a file the previous node outputs is processed instead of it,
  and the output panel says so. If only some items have a file, an item without one is an error, and the example is not
  processed in its place.
- Both changes are version 1.1 of the node. **A node already in a workflow stays at version 1, where Input starts on
  Binary File and a job outputs asset IDs, and behaves as before.** Both versions have Image URL.

## 0.1.12 — 2026-11-30

### Changed

- An execution that one of the node's own checks stops — no file under Binary Property, Input None on an op that needs
  an image, an empty Prompt, Parameters that are not JSON, Asset IDs that are not `ast_…` ids, and the like — ends with
  one more read of the op catalogue (`GET /api/v1/ops`), marked `X-ImageStep-Context: execute-failed:<check>`. The
  check is a fixed code such as `no-binary` or `prompt-empty`; no parameter value, file name or prompt goes with it.
  ImageStep's usage log keeps the code, so support can see which check stopped a run, where 0.1.6–0.1.11 showed only
  that an execution had started. One read per execution, however many items were stopped (the first stopped item's
  check), sent once and never retried; if it fails, the node's own error is unchanged.

## 0.1.11 — 2026-11-25

### Fixed

- The Preset list says which presets take a prompt: each option reads `takes a prompt` (one AI step), `no AI step —
  leave Prompt empty`, or `several steps — leave Prompt empty`. A Preset → Run with Prompt filled on a preset with no
  AI step, or with several steps, stops in the node and names the fix — clear Prompt, or pick a generate or edit
  preset — before anything is uploaded or submitted. It used to submit the job, which the API refused with `400
  invalid_param`. The node reads the preset (at the pinned Version) only when Prompt is filled, once per execution; if
  that read fails, the job is sent as before and the API answers.

## 0.1.10 — 2026-11-20

### Changed

- Every request to the ImageStep API carries `X-ImageStep-Instance`: a SHA-256 hash of the n8n instance's id, never
  the id itself. ImageStep gives its free welcome credit once per person; when one n8n instance calls with the keys of
  two accounts, the newer account loses what is left of an unpaid welcome credit. Nothing else changes, and uploads
  to storage do not carry it. No header is sent when n8n gives no instance id.

### Security

- The trigger runs the workflow once per event id while a signature for it can still verify. Inside the Signature
  Tolerance (up to an hour) a delivery sent again used to pass the signature check and run the workflow again; it is
  now answered `200` and runs nothing, and so is a retry whose first `200` was lost. The node keeps up to 1000 recent
  ids in its static data, each for the tolerance.

## 0.1.9 — 2026-10-26

### Fixed

- An empty Prompt on `generate` or `edit` stops in the node — most often an expression that resolved to nothing for
  the item — and says so, naming `{{ $json.chatInput }}`, where a Chat Trigger puts its text. It used to submit the job,
  which the API refused for its missing prompt.
- `render_template` runs. With Store Result off and a Binary File or one Asset ID it was sent to the synchronous
  transform endpoint, which answers it with a 400 (its synchronous form is `POST /api/v1/images/render`); it now runs as
  a job. And left on Binary File after a node with no file, it runs as Input None does, as `generate` already did —
  it used to stop asking for an image it never reads.

## 0.1.8 — 2026-10-26

### Fixed

- Input None with an op that works on an image — every op but `generate` and `render_template`, the default
  `remove_bg` included — stops in the node and says how to draw from text: set Op to generate and put the text in
  Prompt. It used to submit the job, which the API refused for its missing asset id without naming the op that needs
  none.
- Asset IDs takes asset IDs (`ast_…`) and nothing else. A value with anything else in it — the previous node's whole
  output mapped into the field, or a sentence — stops in the node, quoting the first 60 characters it got and naming
  the expression that maps the ID alone. It used to be cut at every space and comma and sent, and the API answered with
  a 404 that listed each piece.

## 0.1.7 — 2026-10-25

### Fixed

- The trigger's items carry `apiVersion`. 0.1.5 said they did, and the API has sent it with every event since, but the
  node left it out of the item.

## 0.1.6 — 2026-10-25

### Changed

- Every execution reads the op catalogue (`GET /api/v1/ops`) once at its start, whatever the node is set to and before
  it checks anything itself, and says so with an `X-ImageStep-Context: execute` header; the Op and Preset dropdowns
  send `X-ImageStep-Context: load-options`. ImageStep's usage log keeps which it was, so support can tell a node that
  ran and stopped inside n8n — an item with no file, say, which in 0.1.5 sent no request at all — from one that was
  only opened. Nothing else is sent, and a catalogue that cannot be read still never stops the execution.

## 0.1.5 — 2026-10-21

### Changed

- The API Key field's hint says where a key comes from: the console's Account → API keys. It said Settings → API keys,
  and the console has no Settings.

- A file the API will not stage fails the node with the API's own code: `unsupported_format` (not an image),
  `payload_too_large` (over 100 MB) or `invalid_param` (no size), each naming its parameter. It used to say
  `invalid_param (param: file)` for all three.

### Added

- The trigger's items carry `apiVersion` (`"v1"`), which the API now sends with every event — the version of the
  body's shape. What may change inside `v1`: https://imagestep.dev/docs/changelog.
- Job references carry what the MCP server's always had: each item's `index` (where it stands in the job — a page of
  items is not always contiguous) and `variant`, and on a failed job the job-level `errorCode` and `retryable` —
  whether a resume is worth its price.

### Fixed

- An item with no file on Input Binary File — the default, and what a new workflow's first run hands it after Manual
  Trigger — stops the node with what to do instead: where the image can come from (Asset → Upload From URL or an HTTP
  Request node with Response Format: File, then Input Asset IDs), and that generate needs none. It used to stop on
  n8n's own "expects the node's input data to contain a binary file" with no next step. On generate such an item now
  runs from the prompt, as Input None would; edit and analyze, which need an image, still stop. A notice above the Op
  field says where each kind of input comes from.
- A Binary File input whose ingest failed — not an image the service can read, say — is now that item's error, with
  the upload's `code` and `retryable`, and no job is submitted on it. The job used to be accepted and fail item by item.
- Asset references carry `error` on a `FAILED` asset (Asset → Upload, Get, List): why ingest failed, and whether
  uploading again can help. Upload From URL's row for a URL whose ingest failed after it was fetched carries the same
  `error` beside its asset.
- An answer with no error envelope — an edge's bare 429, a proxy's HTML 502 — is retryable when it is a 429, as in both
  SDKs: a bare 429 was final, so Retry On Fail and the node's own retries gave up on the one failure most worth
  retrying. Its `code` is `null` instead of `internal_error` / `unknown_error`, codes the API did not send, and the
  message names the HTTP status instead.

## 0.1.4 — 2026-10-03

### Changed

- The source moved to a repository of its own,
  [imagestep/n8n-nodes-imagestep](https://github.com/imagestep/n8n-nodes-imagestep), with the package at its root, and
  releases are published from there: n8n's Creator Portal looks for a node's sources at the root of the repository the
  package names. The built package is the same.

## 0.1.3 — 2026-10-03

### Changed

- The node is written in TypeScript, in the layout of n8n's node starter: `credentials/ImageStepApi.credentials.ts`,
  `nodes/ImageStep/ImageStep.node.ts` and `nodes/ImageStepTrigger/ImageStepTrigger.node.ts`, compiled by `tsc` with
  `strict` on. n8n's Creator Portal asks for TypeScript sources before it verifies a node. The built package is the
  same: `dist/` keeps its paths, the nodes and the credential keep their names, fields and defaults, and there are
  still no runtime dependencies.

## 0.1.2 — 2026-10-03

### Changed

- The sources moved from `src/` to the package root (`nodes/`, `credentials/`, `lib/`), where n8n's Creator Portal and
  its scanner look for them in the source repository. The built package (`dist/`) is unchanged.

## 0.1.1 — 2026-10-03

### Fixed

- Passes n8n's community package scan: `package.json` names an author with an email, and the node waits with
  n8n-workflow's `sleep` helper instead of the `setTimeout` global.

## 0.1.0 — 2026-10-03

First release of the [ImageStep](https://imagestep.dev) community node for [n8n](https://n8n.io).

- **ImageStep** node with four resources: Asset (upload an n8n binary or upload from URLs, get, list, list
  collections, publish), Operation (every op in the catalogue: generate, edit, remove background, upscale, resize,
  convert and more), Preset (run a saved, versioned list of steps) and Job (get, or wait until it settles, with its
  outputs).
- **ImageStep Trigger** starts a workflow when a job finishes, from a signed webhook, so nothing polls.
- Every run can be priced first with Dry Run; `retryable` errors are retried inside the node with one
  `Idempotency-Key`, so a retry never charges twice.
- Two workflow templates ship in the package. Zero runtime dependencies: every request goes through n8n's own HTTP
  helpers.
