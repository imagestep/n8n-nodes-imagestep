import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { NodeHelpers, Workflow } from "n8n-workflow";
import * as api from "../lib/api.ts";
import { presetPromptSlot } from "../lib/ops.ts";
import { ImageStep } from "../nodes/ImageStep/ImageStep.node.ts";
import { properties } from "../nodes/ImageStep/description.ts";
import { fakeContext, fail, ok } from "./fake-context.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const sha1 = createHash("sha1").update(png).digest("hex");

/** The calls after the execution's catalogue read (#873), which every execution sends first, whatever it is set to. */
function afterCatalogue(ctx) {
  const [first, ...rest] = ctx.calls;
  expect(`${first?.method} ${first && new URL(first.url).pathname}`).toBe("GET /api/v1/ops");
  expect(first.headers["X-ImageStep-Context"]).toBe("execute");
  return rest;
}

/**
 * A local failure's whole trace (#1036): the execution's catalogue read, then one more read saying which of the node's
 * own checks stopped it — and nothing else. Returns that read's `X-ImageStep-Context`.
 */
function stoppedBy(ctx) {
  const rest = afterCatalogue(ctx);
  expect(rest.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual(["GET /api/v1/ops"]);
  return rest[0].headers["X-ImageStep-Context"];
}

/** What the node was set to, as the read {@link stoppedBy} returns says it beside the check (#1134). */
function settingsSent(ctx) {
  expect(ctx.calls[0].headers).not.toHaveProperty("X-ImageStep-Node-Settings");
  return ctx.calls.at(-1).headers["X-ImageStep-Node-Settings"];
}

/** Routes for the whole upload flow: stage → PUT → finish → poll (PROCESSING once, then DONE). */
function uploadRoutes(seen) {
  let polls = 0;
  return {
    "POST /api/v1/assets/stage-upload": (req) => {
      seen.stage = req.body;
      return ok([{ objectId: "obj1", url: "https://storage.test/bucket/obj1?sig=1", sha1Hash: sha1 }]);
    },
    "PUT storage.test/bucket/obj1": (req) => {
      seen.put = req;
      return { status: 200, body: "" };
    },
    "POST /api/v1/assets/finish-upload": (req) => {
      seen.finish = req.body;
      return ok([{ id: "ast_1", name: "cat.png", status: "PROCESSING" }]);
    },
    "POST /api/v1/assets/status": () => {
      polls++;
      return ok({ items: [{ id: "ast_1", status: polls === 1 ? "PROCESSING" : "DONE" }] });
    },
    "GET /api/v1/assets/ast_1": () =>
      ok({ id: "ast_1", name: "cat.png", status: "DONE", image: { mimeType: "image/png", width: 1, height: 1 } })
  };
}

describe("uploadBinary — stage → presigned PUT → finish → poll", () => {
  it("hashes the buffer, PUTs it unauthenticated with the binary's mime type, then waits for DONE", async () => {
    const seen = {};
    const ctx = fakeContext({ routes: uploadRoutes(seen), binary: { data: { buffer: png, fileName: "cat.png", mimeType: "image/png" } } });

    const asset = await api.uploadBinary(ctx, 0, "data", { collection: "shop", intervalMs: 1 });

    expect(asset).toMatchObject({ id: "ast_1", status: "DONE" });
    expect(seen.stage).toEqual([{ fileName: "cat.png", fileSize: png.length, sha1Hash: sha1 }]);
    expect(seen.put.via).toBe("plain");
    expect(seen.put.headers["Content-Type"]).toBe("image/png");
    expect(Buffer.isBuffer(seen.put.body) && seen.put.body.equals(png)).toBe(true);
    expect(seen.put.json).toBe(false);
    expect(seen.finish).toEqual([{ objectId: "obj1", name: "cat.png", collection: "shop" }]);
    expect(ctx.calls.map((c) => `${c.via} ${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "auth POST /api/v1/assets/stage-upload",
      "plain PUT /bucket/obj1",
      "auth POST /api/v1/assets/finish-upload",
      "auth POST /api/v1/assets/status",
      "auth POST /api/v1/assets/status",
      "auth GET /api/v1/assets/ast_1"
    ]);
    // Every API write carries an Idempotency-Key and the package User-Agent; the storage PUT does not.
    for (const c of ctx.calls.filter((c) => c.via === "auth")) {
      expect(c.headers["User-Agent"]).toBe(`n8n-nodes-imagestep/${pkg.version}`);
      if (c.method === "POST") expect(c.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
      else expect(c.headers["Idempotency-Key"]).toBeUndefined();
    }
    expect(seen.put.headers["Idempotency-Key"]).toBeUndefined();
    // Every API call names the n8n instance by a hash of its id, never the id; the storage PUT does not.
    const instance = createHash("sha256").update("n8n-instance\ninstance-1").digest("hex");
    for (const c of ctx.calls.filter((c) => c.via === "auth")) expect(c.headers["X-ImageStep-Instance"]).toBe(instance);
    expect(seen.put.headers["X-ImageStep-Instance"]).toBeUndefined();
  });

  it("reuses the existing asset when the service already holds the bytes (sha1 dedupe)", async () => {
    const seen = {};
    const routes = uploadRoutes(seen);
    routes["POST /api/v1/assets/stage-upload"] = () =>
      ok([{ objectId: "obj1", url: "https://storage.test/bucket/obj1", exists: true, existingAssetId: "ast_old" }]);
    routes["GET /api/v1/assets/ast_old"] = () => ok({ id: "ast_old", status: "DONE" });
    const ctx = fakeContext({ routes, binary: { data: { buffer: png, fileName: "cat.png", mimeType: "image/png" } } });
    const asset = await api.uploadBinary(ctx, 0, "data", { wait: false });
    expect(asset.id).toBe("ast_old");
    expect(ctx.calls.some((c) => c.method === "PUT")).toBe(false);
    expect(ctx.calls.some((c) => c.method === "POST" && c.url.endsWith("/finish-upload"))).toBe(false);
  });

  it("still PUTs when `exists` comes without a reusable asset id (the slot is empty)", async () => {
    const seen = {};
    const routes = uploadRoutes(seen);
    routes["POST /api/v1/assets/stage-upload"] = () => ok([{ objectId: "obj1", url: "https://storage.test/bucket/obj1", exists: true }]);
    const ctx = fakeContext({ routes, binary: { data: { buffer: png, fileName: "cat.png", mimeType: "image/png" } } });
    await api.uploadBinary(ctx, 0, "data", { wait: false });
    expect(ctx.calls.some((c) => c.method === "PUT")).toBe(true);
  });

  it("surfaces a rejected file (size limit) as a non-retryable error naming the parameter", async () => {
    const routes = uploadRoutes({});
    routes["POST /api/v1/assets/stage-upload"] = () =>
      ok([
        {
          failure: { code: "payload_too_large", message: "File exceeds 100 MB size limit", retryable: false, param: "fileSize" },
          error: "File exceeds 100 MB size limit"
        }
      ]);
    const ctx = fakeContext({ routes, binary: { data: { buffer: png, fileName: "cat.png", mimeType: "image/png" } } });
    // The service's code (#755); the node used to say `invalid_param` for every refusal.
    await expect(api.uploadBinary(ctx, 0, "data")).rejects.toThrow(/payload_too_large \(param: fileSize\): File exceeds/);
  });
});

/** Routes for a job that completes on the first poll with one output. */
/** Where `GET /assets/{id}/content` redirects: the signature is a credential, and no output, error or hint may carry it. */
function signedUrl(id) {
  return `https://storage.test/${id}?X-Amz-Signature=SIGNATURE`;
}

function jobRoutes(seen, { publish = true } = {}) {
  return {
    "POST /api/v1/jobs": (req, url) => {
      seen.job = req.body;
      seen.dryRun = url.searchParams.get("dryRun");
      if (seen.dryRun) return ok({ type: "ai-remove-bg", totalItems: 2, costPerItem: 5, estimatedCredits: 10, sufficientCredit: true });
      return ok({ id: "job1", type: "ai-remove-bg", status: "PENDING", items: [] });
    },
    "GET /api/v1/jobs/job1": (req) => {
      seen.jobWait = req.qs?.wait; // n8n carries the query apart from the URL
      return ok({
        id: "job1",
        type: "ai-remove-bg",
        status: "COMPLETED",
        actualCredits: 10,
        items: [
          { status: "COMPLETED", sourceAssetId: "ast_1", resultAssetId: "out1" },
          { status: "COMPLETED", sourceAssetId: "ast_2", resultAssetId: "out2" }
        ]
      });
    },
    // The run's products, newest first — the listing's order, not the items' (#441 / #522).
    "GET /api/v1/assets": (req) => {
      seen.outputsQuery = req.qs;
      return ok(
        [
          { id: "out2", name: "b.png", status: "DONE", image: { mimeType: "image/png", width: 5, height: 6 } },
          { id: "out1", name: "a.png", status: "DONE", image: { mimeType: "image/png", width: 3, height: 4 } }
        ],
        { page: 0, perPage: 100, total: 2, hasMore: false }
      );
    },
    "POST /api/v1/assets/update": (req) => {
      seen.publish = req.body;
      if (!publish) return ok([]);
      return ok(
        req.body.ids.map((id) => ({
          id,
          name: `${id}.png`,
          status: "DONE",
          published: true,
          publicUrl: `https://cdn.test/${id}`,
          image: { mimeType: "image/png", width: 3, height: 4 }
        }))
      );
    },
    // The private read of each product (#1122): a redirect to a signed storage URL, which answers with the bytes.
    ...Object.fromEntries(
      ["out1", "out2"].flatMap((id) => [
        [`GET /api/v1/assets/${id}/content`, () => ({ status: 302, headers: { location: signedUrl(id) }, body: "" })],
        [`GET storage.test/${id}`, () => ({ status: 200, headers: { "content-type": "image/png" }, body: Buffer.from(id) })]
      ])
    ),
    "GET cdn.test/out1": () => ({ status: 200, headers: { "content-type": "image/png" }, body: png }),
    "GET cdn.test/out2": () => ({ status: 200, headers: { "content-type": "image/png" }, body: png })
  };
}

describe("ImageStep node — Operation → Run", () => {
  it("submits the op over asset ids, waits, publishes, and returns one jobRef with public URLs", async () => {
    const seen = {};
    const ctx = fakeContext({
      routes: jobRoutes(seen),
      params: {
        resource: "op",
        operation: "run",
        op: "remove_bg",
        inputMode: "assetIds",
        assetIds: "ast_1, ast_2",
        parameters: "{}",
        storeResult: true,
        wait: true,
        publish: true
      }
    });
    const [out] = await new ImageStep().execute.call(ctx);
    // Wait is on, so the wait starts on the submit itself (#355): the service holds it for up to its 60 s ceiling.
    expect(seen.job).toEqual({ op: "remove_bg", assetIds: ["ast_1", "ast_2"], wait: 60 });
    // …and what is left of Wait Seconds (180 by default) goes to a long-poll read, never a fixed-interval poll.
    expect(seen.jobWait).toBe(60);
    expect(seen.publish).toEqual({ ids: ["out1", "out2"], published: true });
    expect(out).toHaveLength(1);
    expect(out[0].pairedItem).toEqual({ item: 0 });
    expect(out[0].json).toMatchObject({ jobId: "job1", status: "COMPLETED", completedItems: 2, failedItems: 0, creditsCharged: 10 });
    expect(out[0].json.outputs.map((o) => o.publicUrl)).toEqual(["https://cdn.test/out1", "https://cdn.test/out2"]);
    expect(out[0].json.outputs[0]).toMatchObject({ assetId: "out1", width: 3, height: 4, mimeType: "image/png" });
  });

  /**
   * #564 — an AI op has to run as a job, and with Store Result off the switches that would publish are hidden: n8n answers
   * a hidden field with the node's fallback, and Publish's was on. Every output went to a public URL while the field said
   * nothing is published. A stale `publish: true` (a template written with Store Result on) must not reach it either.
   */
  it("with Store Result off, a version 1 node waits for the job, publishes nothing and outputs asset ids, no image", async () => {
    for (const params of [{}, { publish: true, downloadOutput: true }]) {
      const seen = {};
      const ctx = fakeContext({
        typeVersion: 1,
        routes: jobRoutes(seen),
        params: { resource: "op", operation: "run", op: "remove_bg", inputMode: "assetIds", assetIds: "ast_1, ast_2", ...params }
      });
      const [out] = await new ImageStep().execute.call(ctx);
      expect(seen.publish).toBeUndefined();
      expect(ctx.calls.some((c) => c.url.includes("/assets/update") || c.url.startsWith("https://cdn.test/"))).toBe(false);
      // #1122 gave version 1.1 the images. A workflow built on version 1 counts on this one item, field for field.
      expect(ctx.calls.some((c) => c.url.includes("/content"))).toBe(false);
      expect(Object.keys(out[0])).toEqual(["json", "pairedItem"]);
      expect(out).toHaveLength(1);
      expect(out[0].json).not.toHaveProperty("output");
      expect(out[0].json.outputs.map((o) => [o.assetId, o.publicUrl])).toEqual([
        ["out1", undefined],
        ["out2", undefined]
      ]);
    }
  });

  describe("Store Result off hands a job's images back (#1122)", () => {
    const params = { resource: "op", operation: "run", op: "remove_bg", inputMode: "assetIds", assetIds: "ast_1, ast_2" };
    const contentCalls = (ctx) => ctx.calls.filter((c) => /\/content$|storage\.test/.test(c.url));

    it("one item per output with the file it made in `data`, for an op and for a preset, and nothing published", async () => {
      for (const run of [params, { ...params, resource: "preset", preset: "builtin-util-to-webp" }]) {
        const seen = {};
        const ctx = fakeContext({ routes: jobRoutes(seen), params: run });
        const [out] = await new ImageStep().execute.call(ctx);
        expect(out.map((o) => [o.json.output.assetId, Buffer.from(o.binary.data.data, "base64").toString(), o.pairedItem])).toEqual([
          ["out1", "out1", { item: 0 }],
          ["out2", "out2", { item: 0 }]
        ]);
        expect(out[0].binary.data).toMatchObject({ fileName: "a.png", mimeType: "image/png" });
        expect(out[0].json).toMatchObject({ jobId: "job1", status: "COMPLETED", creditsCharged: 10 });
        expect(out[0].json.outputs).toHaveLength(2);
        expect(seen.publish).toBeUndefined();
        expect(ctx.hints).toEqual([]);
      }
    });

    it("the redirect is not followed with the API key: storage is asked by a request of its own, with no credential", async () => {
      const ctx = fakeContext({ routes: jobRoutes({}), params });
      const [out] = await new ImageStep().execute.call(ctx);
      const [first, second] = contentCalls(ctx);
      // n8n's helper would take `Authorization` along to another host, so `auth` must never be the one that follows.
      expect(first).toMatchObject({ via: "auth", disableFollowRedirect: true, qs: { variant: "original" } });
      expect(second).toMatchObject({ via: "plain", url: signedUrl("out1") });
      expect(second.headers).toBeUndefined();
      expect(JSON.stringify(out)).not.toContain("SIGNATURE");
    });

    it("the file is named for its bytes, whatever the asset is called", async () => {
      for (const [name, type, fileName] of [
        ["photo.jpg", "image/webp", "photo.webp"],
        ["Dr. Smith", "image/png; charset=binary", "Dr. Smith.png"]
      ]) {
        const routes = jobRoutes({});
        routes["GET /api/v1/assets"] = () => ok([{ id: "out1", name, status: "DONE" }], { page: 0, total: 1, hasMore: false });
        routes["GET storage.test/out1"] = () => ({ status: 200, headers: { "content-type": type }, body: Buffer.from("x") });
        const [out] = await new ImageStep().execute.call(fakeContext({ routes, params }));
        expect(out[0].binary.data.fileName).toBe(fileName);
      }
    });

    it("an image that cannot be fetched costs nothing already paid for: its item keeps the asset id and says why", async () => {
      const routes = jobRoutes({});
      let asked = 0;
      routes["GET storage.test/out1"] = () => (asked++, { status: 503, headers: {}, body: "" });
      const ctx = fakeContext({ routes, params });
      const [out] = await new ImageStep().execute.call(ctx);
      expect(asked).toBe(3); // a 5xx is retried, each time on a URL signed afresh
      expect(out[0]).not.toHaveProperty("binary");
      expect(out[0].json).toMatchObject({
        jobId: "job1",
        output: { assetId: "out1" },
        downloadError: "ImageStep's storage answered HTTP 503"
      });
      expect(out[1].json).not.toHaveProperty("downloadError");
      expect(out[1].binary.data.fileName).toBe("b.png");
      expect(ctx.hints).toHaveLength(1);
      expect(ctx.hints[0]).toMatchObject({ type: "warning", location: "outputPane" });
      expect(ctx.hints[0].message).toMatch(/^One result has no image here: ImageStep's storage answered HTTP 503\. /);
    });

    it("no answer from storage: the rest is not waited for one by one, and the signed URL in n8n's error goes nowhere", async () => {
      const routes = jobRoutes({});
      routes["GET storage.test/out1"] = (call) => {
        throw Object.assign(new Error(`connect ETIMEDOUT ${call.url}`), { code: "ETIMEDOUT", config: { url: call.url } });
      };
      const ctx = fakeContext({ routes, params });
      const [out] = await new ImageStep().execute.call(ctx);
      expect(out.map((o) => [o.json.output.assetId, o.json.downloadError])).toEqual([
        ["out1", "ImageStep's storage gave no answer (ETIMEDOUT)"],
        ["out2", "ImageStep's storage gave no answer (ETIMEDOUT)"]
      ]);
      expect(contentCalls(ctx).some((c) => c.url.includes("out2"))).toBe(false);
      expect(ctx.hints[0].message).toMatch(/^2 results have no image here: /);
      expect(JSON.stringify([out, ctx.hints])).not.toContain("SIGNATURE");
    });

    it("no answer from the API: storage is never asked, and n8n's error, which carries the request, goes nowhere", async () => {
      const routes = jobRoutes({});
      routes["GET /api/v1/assets/out1/content"] = () => {
        const cause = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        throw Object.assign(new Error("request failed: Bearer KEY", { cause }), { config: { headers: { Authorization: "KEY" } } });
      };
      const ctx = fakeContext({ routes, params });
      const [out] = await new ImageStep().execute.call(ctx);
      expect(out.map((o) => [o.json.output.assetId, o.json.downloadError])).toEqual([
        ["out1", "ImageStep gave no answer (ECONNRESET)"],
        ["out2", "ImageStep gave no answer (ECONNRESET)"]
      ]);
      // Three tries for the first output, none for the second.
      expect(contentCalls(ctx).map((c) => new URL(c.url).pathname)).toEqual(Array(3).fill("/api/v1/assets/out1/content"));
      expect(JSON.stringify([out, ctx.hints])).not.toContain("KEY");
    });

    it("the service's own refusal is the reason given, and a disk that is full is one too", async () => {
      const routes = jobRoutes({});
      routes["GET /api/v1/assets/out1/content"] = () =>
        fail(404, { code: "asset_not_found", message: "Asset not found: out1", retryable: false });
      const ctx = fakeContext({ routes, params });
      ctx.helpers.prepareBinaryData = async () => {
        throw new Error("ENOSPC: no space left on device");
      };
      const [out] = await new ImageStep().execute.call(ctx);
      expect(out.map((o) => o.json.downloadError)).toEqual([
        "ImageStep asset_not_found: Asset not found: out1",
        "ENOSPC: no space left on device"
      ]);
    });

    it("asset IDs alone stay one setting away, and Dry Run, Wait off and Job → Wait answer as they did", async () => {
      for (const changed of [
        { storeResult: true, publish: false },
        { storeResult: true, wait: false },
        { dryRun: true },
        { resource: "job", operation: "wait", jobId: "job1", publish: false }
      ]) {
        const ctx = fakeContext({ routes: jobRoutes({}), params: { ...params, ...changed } });
        const [out] = await new ImageStep().execute.call(ctx);
        expect(out, JSON.stringify(changed)).toHaveLength(1);
        expect(out[0]).not.toHaveProperty("binary");
        expect(contentCalls(ctx)).toEqual([]);
      }
    });

    it("a job with no output is one item, as before", async () => {
      const routes = jobRoutes({});
      routes["GET /api/v1/jobs/job1"] = () =>
        ok({
          id: "job1",
          type: "ai-edit",
          status: "FAILED",
          completedItems: 0,
          failedItems: 1,
          items: [{ status: "FAILED", error: "no" }]
        });
      const ctx = fakeContext({ routes, params });
      const [out] = await new ImageStep().execute.call(ctx);
      expect(out).toHaveLength(1);
      expect(out[0].json).toMatchObject({ status: "FAILED", outputs: [] });
      expect(ctx.hints).toEqual([]);
    });
  });

  it("uploads the binary first when the input is a file, and passes prompt / count / model / parameters / collection", async () => {
    const seen = {};
    const routes = { ...uploadRoutes(seen), ...jobRoutes(seen) };
    const ctx = fakeContext({
      routes,
      binary: { data: { buffer: png, fileName: "cat.png", mimeType: "image/png" } },
      params: {
        resource: "op",
        operation: "run",
        op: "edit",
        inputMode: "binary",
        binaryProperty: "data",
        prompt: "make it blue",
        parameters: '{"strength": 0.5}',
        options: { model: "google/x", collection: "shop" },
        wait: false
      }
    });
    // uploadBinary polls with the default interval; make the asset ready on the first poll.
    routes["POST /api/v1/assets/status"] = () => ok({ items: [{ id: "ast_1", status: "DONE" }] });
    routes["GET /api/v1/assets/ast_1"] = () => ok({ id: "ast_1", status: "DONE" });
    const [out] = await new ImageStep().execute.call(ctx);
    expect(seen.finish[0].collection).toBe("shop");
    expect(seen.job).toEqual({
      op: "edit",
      assetIds: ["ast_1"],
      prompt: "make it blue",
      model: "google/x",
      parameters: { strength: 0.5 },
      collection: "shop"
    });
    expect(out[0].json).toMatchObject({ jobId: "job1", status: "PENDING" });
    expect(out[0].json.outputs).toBeUndefined();
  });

  it("a binary whose ingest FAILED is that item's error, with the asset's reason, and no job is submitted (#759)", async () => {
    const seen = {};
    const routes = { ...uploadRoutes(seen), ...jobRoutes(seen) };
    routes["POST /api/v1/assets/status"] = () => ok({ items: [{ id: "ast_1", status: "FAILED" }] });
    routes["GET /api/v1/assets/ast_1"] = () =>
      ok({
        id: "ast_1",
        name: "cat.png",
        status: "FAILED",
        error: { code: "unsupported_format", message: "not an image", retryable: false }
      });
    const params = { resource: "op", operation: "run", op: "upscale", inputMode: "binary", binaryProperty: "data", wait: false };
    const binary = { data: { buffer: png, fileName: "cat.png", mimeType: "image/png" } };
    const err = await new ImageStep().execute.call(fakeContext({ routes, binary, params })).catch((e) => e);
    expect(err.message).toMatch(/unsupported_format \(param: data\): cat.png: not an image/);
    expect(err).toMatchObject({ code: "unsupported_format", param: "data", retryable: false });
    expect(seen.job).toBeUndefined();

    const tolerant = fakeContext({ routes, binary, params });
    tolerant.continueOnFail = () => true;
    const [out] = await new ImageStep().execute.call(tolerant);
    expect(out[0].json).toMatchObject({ code: "unsupported_format", param: "data", retryable: false });
    expect(tolerant.calls.some((c) => c.method === "POST" && new URL(c.url).pathname === "/api/v1/jobs")).toBe(false);
  });

  it("generate needs no input and sends count", async () => {
    const seen = {};
    const ctx = fakeContext({
      routes: jobRoutes(seen),
      params: { resource: "op", operation: "run", op: "generate", inputMode: "none", prompt: "a red bicycle", count: 2, wait: false }
    });
    await new ImageStep().execute.call(ctx);
    expect(seen.job).toEqual({ op: "generate", prompt: "a red bicycle", count: 2 });
  });

  it("dry run returns the estimate and creates nothing", async () => {
    const seen = {};
    const ctx = fakeContext({
      routes: jobRoutes(seen),
      params: { resource: "op", operation: "run", op: "remove_bg", inputMode: "assetIds", assetIds: "ast_1,ast_2", dryRun: true }
    });
    const [out] = await new ImageStep().execute.call(ctx);
    expect(seen.dryRun).toBe("true");
    expect(out[0].json).toEqual({
      dryRun: true,
      request: { op: "remove_bg", assetIds: ["ast_1", "ast_2"] },
      estimate: { type: "ai-remove-bg", totalItems: 2, costPerItem: 5, estimatedCredits: 10, sufficientCredit: true }
    });
    expect(afterCatalogue(ctx)).toHaveLength(1);
  });

  // #572 → #586: pricing a binary used to mean uploading it — a dry run that left an asset behind. It is priced by count.
  it("dry run over a Binary File prices one image and uploads nothing — on an op and on a preset", async () => {
    for (const [params, request] of [
      [
        { resource: "op", operation: "run", op: "remove_bg" },
        { op: "remove_bg", imageCount: 1 }
      ],
      [
        { resource: "preset", operation: "run", preset: "builtin-util-to-webp" },
        { presetId: "builtin-util-to-webp", assetIds: [], imageCount: 1 }
      ]
    ]) {
      const seen = {};
      const ctx = fakeContext({
        routes: { ...uploadRoutes({}), ...jobRoutes(seen) },
        binary: { data: { buffer: png, fileName: "cat.png", mimeType: "image/png" } },
        params: { ...params, inputMode: "binary", binaryProperty: "data", dryRun: true }
      });
      const [out] = await new ImageStep().execute.call(ctx);
      expect(seen.dryRun).toBe("true");
      expect(out[0].json.request).toEqual(request);
      expect(afterCatalogue(ctx)).toHaveLength(1); // the dry run, and no upload before it

      // The binary still has to be there, as it would for the run.
      const missing = fakeContext({ routes: jobRoutes({}), binary: {}, params: { ...params, inputMode: "binary", dryRun: true } });
      await expect(new ImageStep().execute.call(missing)).rejects.toThrow(/has no binary property 'data'/);
      expect(stoppedBy(missing)).toBe("execute-failed:no-binary");
    }
  });

  it("downloads each output into the `data` binary, one item per output", async () => {
    const ctx = fakeContext({
      routes: jobRoutes({}),
      params: {
        resource: "op",
        operation: "run",
        op: "remove_bg",
        inputMode: "assetIds",
        assetIds: "ast_1,ast_2",
        storeResult: true,
        wait: true,
        publish: true,
        downloadOutput: true
      }
    });
    const [out] = await new ImageStep().execute.call(ctx);
    expect(out).toHaveLength(2);
    expect(out[1].json.output.assetId).toBe("out2");
    expect(out[1].binary.data).toMatchObject({ fileName: "out2.png", mimeType: "image/png", data: png.toString("base64") });
    const cdn = ctx.calls.filter((c) => c.url.startsWith("https://cdn.test/"));
    expect(cdn.map((c) => c.via)).toEqual(["plain", "plain"]);
    expect(cdn[0].encoding).toBe("arraybuffer");
  });

  it("maps an API error to a NodeApiError carrying code, param and retryable — and to a row under continueOnFail", async () => {
    const routes = {
      "POST /api/v1/jobs": () =>
        fail(400, { code: "invalid_param", message: "format must be one of: webp, png", retryable: false, param: "format" })
    };
    const params = {
      resource: "op",
      operation: "run",
      op: "convert",
      inputMode: "assetIds",
      assetIds: "ast_1",
      parameters: '{"format":"bmp"}'
    };
    const ctx = fakeContext({ routes, params });
    const err = await new ImageStep().execute.call(ctx).catch((e) => e);
    expect(err.constructor.name).toBe("NodeApiError");
    expect(err.message).toMatch(/invalid_param \(param: format\): format must be one of/);
    expect(err.description).toMatch(/retryable=false/);
    expect(err).toMatchObject({ code: "invalid_param", param: "format", retryable: false, httpCode: "400" });

    const tolerant = fakeContext({ routes, params });
    tolerant.continueOnFail = () => true;
    const [out] = await new ImageStep().execute.call(tolerant);
    expect(out[0].json).toMatchObject({ code: "invalid_param", param: "format", retryable: false });
    expect(out[0].json.error).toMatch(/format must be one of/);
  });

  /**
   * #570 — running out of Wait Seconds is not a failed job: it keeps running. The error says so in the fields a workflow
   * branches on, and under Continue On Fail the item is the job handle — it used to be `internal_error`, `retryable: false`.
   */
  it("Wait Seconds running out: a retryable error carrying the job, and under Continue On Fail the handle with timedOut", async () => {
    const running = () => ({
      "POST /api/v1/jobs": () => ok({ id: "job1", type: "ai-upscale", status: "PENDING", items: [] }),
      "GET /api/v1/jobs/job1": () => ok({ id: "job1", type: "ai-upscale", status: "PROCESSING", totalItems: 1, items: [] })
    });
    for (const params of [
      { resource: "op", operation: "run", op: "upscale", inputMode: "assetIds", assetIds: "ast_1", storeResult: true, waitSeconds: 0.05 },
      { resource: "job", operation: "wait", jobId: "job1", waitSeconds: 0.05 }
    ]) {
      const err = await new ImageStep().execute.call(fakeContext({ routes: running(), params })).catch((e) => e);
      expect(err).toMatchObject({ retryable: true, timedOut: true, job: { id: "job1", status: "PROCESSING" } });
      expect(err.message).toMatch(/still PROCESSING .* keeps running; continue with Job → Wait/);

      const tolerant = fakeContext({ routes: running(), params });
      tolerant.continueOnFail = () => true;
      const [out] = await new ImageStep().execute.call(tolerant);
      expect(out[0].json).toMatchObject({ jobId: "job1", status: "PROCESSING", timedOut: true, code: null, retryable: true });
      expect(out[0].json.error).toMatch(/keeps running/);
    }
  });

  // Contract §11: the id an operator quotes when reporting a failure — from the envelope, else X-Request-Id (#277).
  it("carries the request id from the error envelope, or from X-Request-Id when the body is not one", async () => {
    const params = {
      resource: "op",
      operation: "run",
      op: "convert",
      inputMode: "assetIds",
      assetIds: "ast_1",
      parameters: '{"format":"webp"}'
    };
    const enveloped = fakeContext({
      routes: {
        "POST /api/v1/jobs": () => fail(503, { code: "provider_unavailable", message: "busy", retryable: true, requestId: "req-body" })
      },
      params
    });
    const fromBody = await new ImageStep().execute.call(enveloped).catch((e) => e);
    expect(fromBody).toMatchObject({ code: "provider_unavailable", retryable: true, requestId: "req-body" });
    expect(fromBody.description).toMatch(/requestId=req-body/);

    const bare = fakeContext({
      routes: { "POST /api/v1/jobs": () => ({ status: 502, headers: { "X-Request-Id": "req-header" }, body: "<html>bad gateway</html>" }) },
      params
    });
    const fromHeader = await new ImageStep().execute.call(bare).catch((e) => e);
    // No envelope, no code (#766): not internal_error, which the service did not say.
    expect(fromHeader).toMatchObject({ code: null, retryable: true, requestId: "req-header" });
    expect(fromHeader.message).toMatch(/^ImageStep HTTP 502: /);
  });
});

const DESCRIPTION = new ImageStep().description;

/**
 * The parameters a node dragged onto the canvas has before anyone touches it, resolved by n8n itself (`NodeHelpers`, what
 * its editor and its executions both use) for a node of `typeVersion` — the version a new node gets unless said otherwise.
 * `overrides` are the fields a person did change.
 */
function editorDefaults(overrides = {}, typeVersion = DESCRIPTION.defaultVersion) {
  return { ...NodeHelpers.getNodeParameters(properties, overrides, true, false, { typeVersion }, DESCRIPTION), ...overrides };
}

// imagestep#852 — Manual Trigger → ImageStep, nothing changed, Execute step: the item carries no file. It used to stop on
// n8n's own "expects the node's input data to contain a binary file" with nothing reaching the service and no next step.
// imagestep#873 — and with the fix, nothing reached the service at all: an execution stopped this way must still leave
// its one catalogue read, marked `execute`, so the service tells it from a node that was only opened.
// imagestep#1119 — a new node starts on Image URL; this is what one set to Binary File does.
describe("Input = Binary File and an item with no file (#852)", () => {
  const binaryFile = (overrides = {}) => editorDefaults({ inputMode: "binary", ...overrides });

  it("sends the execution's catalogue read and the check that stopped it, and says where the image should come from", async () => {
    const ctx = fakeContext({ routes: jobRoutes({}), params: binaryFile() });
    const error = await new ImageStep().execute.call(ctx).catch((e) => e);
    expect(error.constructor.name).toBe("NodeOperationError");
    expect(error.message).toBe("Input is set to Binary File but the incoming item has no binary property 'data'");
    expect(error.description).toContain("set Input to Image URL");
    expect(error.description).toContain("set Input to Asset IDs");
    expect(error.description).toContain("Response Format: File");
    expect(error.description).toContain("choose the generate op");
    // #1134: the way out that needs no other node comes first.
    expect(error.description).toMatch(/^The quickest way: set Input to Image URL\. It starts on an example photo that works right away;/);
    expect(ctx.calls).toHaveLength(2);
    expect(ctx.calls[0]).toMatchObject({ via: "auth", method: "GET", url: "https://api.test/api/v1/ops" });
    expect(ctx.calls[0].headers["X-ImageStep-Context"]).toBe("execute");
    // #1036: the execution ends with one more read, which says it was the missing file that stopped it.
    expect(ctx.calls[1]).toMatchObject({ via: "auth", method: "GET", url: "https://api.test/api/v1/ops" });
    expect(ctx.calls[1].headers["X-ImageStep-Context"]).toBe("execute-failed:no-binary");
  });

  it("the same with Store Result on or Dry Run: the job path asks the same question first", async () => {
    for (const changed of [{ storeResult: true }, { dryRun: true }]) {
      const ctx = fakeContext({ routes: jobRoutes({}), params: binaryFile(changed) });
      const error = await new ImageStep().execute.call(ctx).catch((e) => e);
      expect(error.message).toMatch(/^Input is set to Binary File/);
      expect(stoppedBy(ctx)).toBe("execute-failed:no-binary");
    }
  });

  it("generate left on Binary File runs from the prompt, as Input None would", async () => {
    const seen = {};
    const ctx = fakeContext({ routes: jobRoutes(seen), params: binaryFile({ op: "generate", prompt: "a red bicycle", wait: false }) });
    expect(ctx.getNodeParameter("inputMode", 0)).toBe("binary");
    await new ImageStep().execute.call(ctx);
    expect(seen.job).toEqual({ op: "generate", prompt: "a red bicycle", count: 1 });
    expect(ctx.calls.some((c) => new URL(c.url).pathname === "/api/v1/assets/stage-upload")).toBe(false);
  });

  it("edit and analyze need an image: they stop with the same guidance, and submit nothing", async () => {
    for (const op of ["edit", "analyze"]) {
      const ctx = fakeContext({ routes: jobRoutes({}), params: binaryFile({ op, prompt: "make it blue" }) });
      const error = await new ImageStep().execute.call(ctx).catch((e) => e);
      expect(error.message).toBe("Input is set to Binary File but the incoming item has no binary property 'data'");
      expect(error.description).toContain("set Input to Image URL");
      expect(stoppedBy(ctx)).toBe("execute-failed:no-binary");
    }
  });

  it("a preset says Input None is how one starts from a prompt; Asset → Upload says which node to put first", async () => {
    const preset = fakeContext({ routes: jobRoutes({}), params: editorDefaults({ resource: "preset", preset: "remove-bg" }) });
    const fromPreset = await new ImageStep().execute.call(preset).catch((e) => e);
    expect(fromPreset.message).toMatch(/^Input is set to Binary File/);
    expect(stoppedBy(preset)).toBe("execute-failed:no-binary");
    expect(fromPreset.description).toMatch(/^The quickest way: set Input to Image URL\. It starts on an example photo/);
    expect(fromPreset.description).toContain("set Input to None");

    const upload = fakeContext({ routes: uploadRoutes({}), params: editorDefaults({ resource: "asset", operation: "upload" }) });
    const fromUpload = await new ImageStep().execute.call(upload).catch((e) => e);
    expect(fromUpload.message).toBe("Asset → Upload reads the binary property 'data', but the incoming item has none");
    expect(fromUpload.description).toContain("HTTP Request node with Response Format: File");
    expect(fromUpload.description).toContain("Upload From URL");
    expect(fromUpload.description, "Asset → Upload has no Input field").not.toContain("set Input to");
    expect(stoppedBy(upload)).toBe("execute-failed:no-binary");
  });

  // imagestep#1134 — said only where it is true: with a file on any item the example is not what would run (#1119).
  it("an item with its file under another name is told the name, and the example is not promised", async () => {
    const photo = { buffer: png, fileName: "cat.png", mimeType: "image/png" };
    for (const params of [binaryFile(), editorDefaults({ resource: "preset", preset: "remove-bg" })]) {
      const ctx = fakeContext({ routes: jobRoutes({}), params, binary: { photo } });
      const error = await new ImageStep().execute.call(ctx).catch((e) => e);
      expect(error.description).toMatch(/^This item has a file under another name: set Binary Property to photo\./);
      expect(error.description).toContain("set Input to Image URL and put its address there");
      expect(error.description).not.toContain("example");
    }
    const items = [{ json: {} }, { json: {}, binary: { data: photo } }];
    const mixed = await new ImageStep().execute.call(fakeContext({ routes: jobRoutes({}), params: binaryFile(), items })).catch((e) => e);
    expect(mixed.description).toMatch(/^For an image on the web, set Input to Image URL and put its address there\./);

    const upload = fakeContext({
      routes: uploadRoutes({}),
      params: editorDefaults({ resource: "asset", operation: "upload" }),
      binary: { photo, scan: photo }
    });
    const fromUpload = await new ImageStep().execute.call(upload).catch((e) => e);
    expect(fromUpload.description).toMatch(/^This item has a file under another name: set Binary Property to photo or scan\./);
  });
});

// imagestep#1119 — the third new user in a row whose first Execute was Manual Trigger → ImageStep with every default, and
// who left on the guidance #852 had written for it. A new node now starts on Image URL with an example photo in it.
describe("Input = Image URL, and the example a new node starts on (#1119)", () => {
  const EXAMPLE = "https://imagestep.dev/landing/input.webp";
  const OWN = "https://cdn.example.com/shots/hero.png?v=2";
  const file = (name = "cat.png", mimeType = "image/png") => ({ buffer: png, fileName: name, mimeType });
  const path = (call) => new URL(call.url).pathname;

  /** The routes of a job over an image fetched by URL: from-url makes `ast_url`, the job completes on the first read. */
  function urlRoutes(seen, row = { id: "ast_url", status: "PROCESSING" }) {
    return {
      ...jobRoutes(seen),
      ...uploadRoutes(seen),
      "POST /api/v1/assets/from-url": (req) => {
        seen.urls = [...(seen.urls ?? []), ...req.body.urls];
        seen.fromUrl = req.body;
        return ok(req.body.urls.map((url) => ({ url, ...row })));
      },
      "POST /api/v1/assets/status": (req) => ok({ items: req.body.ids.map((id) => ({ id, status: "DONE" })) }),
      "GET /api/v1/assets/ast_url": () => ok({ id: "ast_url", name: "input", status: "DONE" })
    };
  }
  /** The catalogue as it answers for resize, which has a synchronous form. */
  const withSyncResize = (seen) => ({
    ...urlRoutes(seen),
    "GET /api/v1/ops": () => ok([{ op: "resize", kind: "deterministic", syncEndpoint: "POST /api/v1/images/transform" }]),
    "POST /api/v1/images/transform": (req) => {
      seen.sync = [...(seen.sync ?? []), req];
      return { status: 200, headers: { "content-type": "image/webp" }, body: Buffer.from("OUT") };
    }
  });

  it("the defaults of a new node are remove_bg over the example photo", () => {
    expect(editorDefaults()).toMatchObject({ resource: "op", operation: "run", op: "remove_bg", inputMode: "url", imageUrl: EXAMPLE });
  });

  it("every default, no file: fetches the example, submits the job on it and returns its outputs — no check stops it", async () => {
    const seen = {};
    const ctx = fakeContext({ routes: urlRoutes(seen), params: editorDefaults() });
    const [out] = await new ImageStep().execute.call(ctx);
    expect(seen.urls).toEqual([EXAMPLE]);
    expect(seen.job).toMatchObject({ op: "remove_bg", assetIds: ["ast_url"] });
    expect(out[0].json).toMatchObject({ jobId: "job1", status: "COMPLETED" });
    expect(out[0].json.outputs.length).toBeGreaterThan(0);
    const contexts = ctx.calls.map((c) => c.headers?.["X-ImageStep-Context"]).filter(Boolean);
    expect(contexts).toEqual(["execute"]);
    expect(ctx.hints).toEqual([]);
  });

  it("a synchronous op sends the address itself and hands the bytes back; nothing is stored", async () => {
    const seen = {};
    const ctx = fakeContext({
      routes: withSyncResize(seen),
      params: editorDefaults({ op: "resize", parameters: '{"width":64}', imageUrl: OWN })
    });
    const [out] = await new ImageStep().execute.call(ctx);
    expect(seen.sync).toHaveLength(1);
    expect(seen.sync[0].headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(seen.sync[0].body)).toEqual({ url: OWN });
    expect(out[0].json).toMatchObject({ mode: "sync", stored: false, sourceUrl: OWN });
    expect(out[0].binary.data.fileName).toBe("hero.webp");
    expect(afterCatalogue(ctx).map(path)).toEqual(["/api/v1/images/transform"]);
  });

  it("Collection and Retention Days go to the fetched image; Dry Run prices one image and fetches nothing", async () => {
    const kept = {};
    const options = { collection: "shop", retentionDays: 3 };
    await new ImageStep().execute.call(fakeContext({ routes: urlRoutes(kept), params: editorDefaults({ imageUrl: OWN, options }) }));
    expect(kept.fromUrl).toEqual({ urls: [OWN], ...options });

    for (const [params, request] of [
      [{}, { op: "remove_bg", imageCount: 1 }],
      [
        { resource: "preset", preset: "builtin-util-to-webp", inputMode: "url", imageUrl: OWN },
        { presetId: "builtin-util-to-webp", assetIds: [], imageCount: 1 }
      ]
    ]) {
      const seen = {};
      const ctx = fakeContext({ routes: urlRoutes(seen), params: editorDefaults({ ...params, dryRun: true }) });
      const [out] = await new ImageStep().execute.call(ctx);
      expect(out[0].json.request).toEqual(request);
      expect(seen.urls).toBeUndefined();
    }
  });

  it("a preset takes an Image URL too, and starts on Binary File", async () => {
    expect(editorDefaults({ resource: "preset" }).inputMode).toBe("binary");
    const seen = {};
    const params = editorDefaults({ resource: "preset", preset: "remove-bg", inputMode: "url", imageUrl: OWN });
    await new ImageStep().execute.call(fakeContext({ routes: urlRoutes(seen), params }));
    expect(seen.job).toMatchObject({ presetId: "remove-bg", assetIds: ["ast_url"] });
  });

  it("an address the service cannot use is the item's error, with the service's code, and no job", async () => {
    for (const row of [
      { error: { code: "invalid_param", message: "answered 404", retryable: false } },
      { id: "ast_url", status: "PROCESSING" }
    ]) {
      const seen = {};
      const routes = {
        ...urlRoutes(seen, row),
        "GET /api/v1/assets/ast_url": () =>
          ok({ id: "ast_url", status: "FAILED", error: { code: "invalid_param", message: "answered 404", retryable: false } })
      };
      const error = await new ImageStep().execute.call(fakeContext({ routes, params: editorDefaults({ imageUrl: OWN }) })).catch((e) => e);
      expect(error.message).toBe(`ImageStep invalid_param (param: imageUrl): ${OWN}: answered 404`);
      expect(error).toMatchObject({ code: "invalid_param", retryable: false, param: "imageUrl" });
      expect(seen.job).toBeUndefined();
    }
  });

  it("an empty address, or something that is not one, stops in the node: image-url-invalid", async () => {
    for (const [imageUrl, message] of [
      ["", "Image URL is empty"],
      [undefined, "Image URL is empty"],
      ["shots/hero.png", "Image URL takes one public http(s) address, but got: shots/hero.png"],
      [`${OWN}, ${OWN}`, "Image URL takes one public http(s) address, but got:"]
    ]) {
      const ctx = fakeContext({ routes: urlRoutes({}), params: { ...editorDefaults(), imageUrl } });
      const error = await new ImageStep().execute.call(ctx).catch((e) => e);
      expect(error.message.startsWith(message), error.message).toBe(true);
      expect(stoppedBy(ctx)).toBe("execute-failed:image-url-invalid");
    }
  });

  it("generate left on the example draws from the prompt alone; an address of the user's own goes with it", async () => {
    const drawn = {};
    const params = editorDefaults({ op: "generate", prompt: "a red bicycle" });
    expect(params.inputMode).toBe("url");
    await new ImageStep().execute.call(fakeContext({ routes: urlRoutes(drawn), params }));
    expect(drawn.job.assetIds).toBeUndefined();
    expect(drawn.urls).toBeUndefined();

    const from = {};
    await new ImageStep().execute.call(fakeContext({ routes: urlRoutes(from), params: { ...params, imageUrl: OWN } }));
    expect(from.job.assetIds).toEqual(["ast_url"]);
  });

  // HTTP Request (file) → ImageStep, nothing changed, worked when Input started on Binary File. It still does, on the file.
  it("a file from the previous node runs in place of the example, wherever it sits, and the output panel says so", async () => {
    for (const [binary, property] of [
      [{ data: file() }, "data"],
      [{ notes: file("a.txt", "text/plain"), photo: file() }, "photo"],
      [{ scan: file("a.bin", "application/octet-stream") }, "scan"]
    ]) {
      const seen = {};
      const ctx = fakeContext({ routes: withSyncResize(seen), binary, params: editorDefaults({ op: "resize" }) });
      const [out] = await new ImageStep().execute.call(ctx);
      expect(Buffer.isBuffer(seen.sync[0].body) && seen.sync[0].body.equals(png)).toBe(true);
      expect(Object.keys(out[0].binary)).toEqual([property]);
      expect(ctx.hints).toHaveLength(1);
      expect(ctx.hints[0].message).toContain(`the file in '${property}' was processed instead`);
    }

    const job = {};
    await new ImageStep().execute.call(fakeContext({ routes: urlRoutes(job), binary: { data: file() }, params: editorDefaults() }));
    expect(job.stage).toHaveLength(1);
    expect(job.urls).toBeUndefined();
  });

  it("an address of the user's own is used whatever files the item carries", async () => {
    const seen = {};
    const ctx = fakeContext({ routes: urlRoutes(seen), binary: { data: file() }, params: editorDefaults({ imageUrl: OWN }) });
    await new ImageStep().execute.call(ctx);
    expect(seen.urls).toEqual([OWN]);
    expect(ctx.hints).toEqual([]);
  });

  it("when some items carry a file and one does not, that one stops: the example never takes its place", async () => {
    const seen = {};
    const items = [{ json: {}, binary: { data: file() } }, { json: { error: "404" } }];
    const ctx = fakeContext({ routes: withSyncResize(seen), items, binary: { data: file() }, params: editorDefaults({ op: "resize" }) });
    ctx.continueOnFail = () => true;
    const [out] = await new ImageStep().execute.call(ctx);
    expect(out[0].json.mode).toBe("sync");
    expect(out[1].json.error).toBe("This item has no file, though others from the previous node do");
    expect(seen.sync).toHaveLength(1);
    expect(ctx.calls.at(-1).headers["X-ImageStep-Context"]).toBe("execute-failed:no-binary");
  });

  /**
   * A node as a workflow keeps it, then as an execution reads it — both steps n8n's own: saving leaves out every parameter
   * that is at its default (`getNodeParameters`, returnDefaults false), and `Workflow` puts back the defaults of the
   * version the node was added at.
   */
  function savedThenRun(typeVersion, chosen) {
    const asSaved = NodeHelpers.getNodeParameters(properties, chosen, false, false, { typeVersion }, DESCRIPTION);
    const node = { id: "1", name: "ImageStep", type: "imageStep", typeVersion, position: [0, 0], parameters: asSaved };
    const nodeType = new ImageStep();
    const nodeTypes = { getByName: () => nodeType, getByNameAndVersion: () => nodeType, getKnownTypes: () => ({}) };
    const parameters = new Workflow({ nodes: [structuredClone(node)], connections: {}, active: false, nodeTypes }).nodes.ImageStep
      .parameters;
    return { asSaved, parameters };
  }

  it("the way out the no-binary error names works as it says: Input set to Image URL, nothing else touched (#1134)", async () => {
    for (const [typeVersion, chosen] of [
      [1, { op: "remove_bg", inputMode: "url" }],
      [1.1, { op: "remove_bg", inputMode: "url" }],
      [1, { resource: "preset", preset: "remove-bg", inputMode: "url" }],
      [1.1, { resource: "preset", preset: "remove-bg", inputMode: "url" }]
    ]) {
      const seen = {};
      const ctx = fakeContext({ typeVersion, routes: urlRoutes(seen), params: editorDefaults(chosen, typeVersion) });
      await new ImageStep().execute.call(ctx);
      expect(seen.urls).toEqual([EXAMPLE]);
      expect(seen.job.assetIds).toEqual(["ast_url"]);
    }
  });

  it("a node saved at version 1 keeps Binary File, which its workflow never wrote down, and never fetches the example", async () => {
    const { asSaved, parameters } = savedThenRun(1, { op: "remove_bg", inputMode: "binary", binaryProperty: "data" });
    expect(asSaved).not.toHaveProperty("inputMode");
    expect(parameters).toMatchObject({ op: "remove_bg", inputMode: "binary", binaryProperty: "data" });
    expect(parameters).not.toHaveProperty("imageUrl");

    const seen = {};
    const ctx = fakeContext({ typeVersion: 1, routes: urlRoutes(seen), params: parameters });
    const error = await new ImageStep().execute.call(ctx).catch((e) => e);
    expect(error.message).toBe("Input is set to Binary File but the incoming item has no binary property 'data'");
    expect(stoppedBy(ctx)).toBe("execute-failed:no-binary");
    expect(seen.urls).toBeUndefined();

    const withFile = {};
    await new ImageStep().execute.call(
      fakeContext({ typeVersion: 1, routes: urlRoutes(withFile), binary: { data: file() }, params: parameters })
    );
    expect(withFile.stage).toHaveLength(1);
    expect(withFile.urls).toBeUndefined();
  });

  it("a node saved at version 1.1 comes back as it was: Image URL left out at its default, Binary File written down", () => {
    const untouched = savedThenRun(1.1, editorDefaults());
    expect(untouched.asSaved).not.toHaveProperty("inputMode");
    expect(untouched.parameters).toMatchObject({ inputMode: "url", imageUrl: EXAMPLE });
    const chosen = savedThenRun(1.1, { inputMode: "binary" });
    expect(chosen.asSaved.inputMode).toBe("binary");
    expect(chosen.parameters).toMatchObject({ inputMode: "binary", binaryProperty: "data" });
  });
});

// imagestep#901 — a new user drew from a Chat Trigger: Input None, Op still remove_bg. The service refused the job for its
// missing asset id, twice; then the trigger's whole output went into Asset IDs and came back as a 404 listing twelve
// "ids" cut from its JSON. Neither said that drawing from text is generate with a Prompt.
describe("Input None or Asset IDs that cannot be what the op needs (#901)", () => {
  const chat = JSON.stringify({ action: "sendMessage", sessionId: "4f1c", chatInput: "draw a red bicycle on a white background" });

  it("Input None on an op that needs an image sends only the catalogue read, then points at generate and Prompt", async () => {
    for (const changed of [{}, { storeResult: true }, { dryRun: true }]) {
      const ctx = fakeContext({ routes: jobRoutes({}), params: editorDefaults({ inputMode: "none", ...changed }) });
      expect(ctx.getNodeParameter("op", 0)).toBe("remove_bg");
      const error = await new ImageStep().execute.call(ctx).catch((e) => e);
      expect(error.constructor.name).toBe("NodeOperationError");
      expect(error.message).toBe("Input is set to None, but 'remove_bg' works on an image you give it");
      expect(error.description).toContain("set Op to generate and put the text in Prompt");
      for (const input of ["Image URL", "Binary File", "Asset IDs"]) expect(error.description).toContain(input);
      expect(stoppedBy(ctx)).toBe("execute-failed:input-none-needs-image");
    }
  });

  it("the same for every op the catalogue says needs an image, and a row under continueOnFail", async () => {
    for (const op of ["edit", "analyze", "upscale", "resize"]) {
      const ctx = fakeContext({ routes: jobRoutes({}), params: editorDefaults({ op, inputMode: "none", prompt: "x" }) });
      ctx.continueOnFail = () => true;
      const [out] = await new ImageStep().execute.call(ctx);
      expect(out[0].json.error).toBe(`Input is set to None, but '${op}' works on an image you give it`);
      expect(stoppedBy(ctx)).toBe("execute-failed:input-none-needs-image");
    }
  });

  it("generate still runs with Input None", async () => {
    const generated = {};
    const generate = fakeContext({
      routes: jobRoutes(generated),
      params: editorDefaults({ op: "generate", inputMode: "none", prompt: "a red bicycle", storeResult: true, wait: false })
    });
    await new ImageStep().execute.call(generate);
    expect(generated.job).toEqual({ op: "generate", prompt: "a red bicycle", count: 1 });
  });

  it("Asset IDs holding a whole item (not ast_…) stops before any job, showing what it got", async () => {
    for (const changed of [{}, { storeResult: true }]) {
      const ctx = fakeContext({ routes: jobRoutes({}), params: editorDefaults({ inputMode: "assetIds", assetIds: chat, ...changed }) });
      const error = await new ImageStep().execute.call(ctx).catch((e) => e);
      expect(error.constructor.name).toBe("NodeOperationError");
      expect(error.message).toBe(`Asset IDs takes ImageStep asset IDs (ast_…), but got: ${chat.slice(0, 60)}…`);
      expect(error.description).toContain("{{ $json.assetId }}");
      expect(error.description).toContain("set Op to generate, Input to None, and put the text in Prompt");
      expect(stoppedBy(ctx)).toBe("execute-failed:asset-ids-malformed");
    }
  });

  it("a sentence is refused the same way; a preset and Asset → Publish leave generate out of the hint", async () => {
    const sentence = fakeContext({ routes: jobRoutes({}), params: editorDefaults({ inputMode: "assetIds", assetIds: "draw a cat" }) });
    expect((await new ImageStep().execute.call(sentence).catch((e) => e)).message).toBe(
      "Asset IDs takes ImageStep asset IDs (ast_…), but got: draw a cat"
    );

    const preset = fakeContext({
      routes: jobRoutes({}),
      params: editorDefaults({ resource: "preset", preset: "web-optimize", inputMode: "assetIds", assetIds: "ast_1, job_2" })
    });
    const fromPreset = await new ImageStep().execute.call(preset).catch((e) => e);
    expect(fromPreset.message).toBe("Asset IDs takes ImageStep asset IDs (ast_…), but got: ast_1, job_2");
    expect(fromPreset.description).toContain("set Input to None");
    expect(fromPreset.description).not.toContain("set Op to generate");
    expect(stoppedBy(preset)).toBe("execute-failed:asset-ids-malformed");

    const publish = fakeContext({ routes: jobRoutes({}), params: { resource: "asset", operation: "publish", assetIds: chat } });
    const fromPublish = await new ImageStep().execute.call(publish).catch((e) => e);
    expect(fromPublish.message).toMatch(/^Asset IDs takes ImageStep asset IDs/);
    expect(fromPublish.description).not.toMatch(/generate|Input to None/);
    expect(stoppedBy(publish)).toBe("execute-failed:asset-ids-malformed");
  });

  it("an empty Prompt on generate or edit — an expression that resolved to nothing — stops, naming chatInput", async () => {
    for (const [op, input] of [
      ["generate", { inputMode: "none" }],
      ["edit", { inputMode: "assetIds", assetIds: "ast_1" }]
    ]) {
      const ctx = fakeContext({ routes: jobRoutes({}), params: editorDefaults({ op, ...input, prompt: " " }) });
      const error = await new ImageStep().execute.call(ctx).catch((e) => e);
      expect(error.message).toBe(`Prompt is empty, and '${op}' needs one`);
      expect(error.description).toContain("{{ $json.chatInput }}");
      expect(stoppedBy(ctx)).toBe("execute-failed:prompt-empty");
    }
  });

  it("ast_ ids — as a list or an array an expression made — are submitted as before", async () => {
    for (const assetIds of ["ast_x, ast_y", ["ast_x", "ast_y"]]) {
      const seen = {};
      const ctx = fakeContext({ routes: jobRoutes(seen), params: editorDefaults({ inputMode: "assetIds", assetIds, wait: false }) });
      await new ImageStep().execute.call(ctx);
      expect(seen.job).toEqual({ op: "remove_bg", assetIds: ["ast_x", "ast_y"] });
    }
  });
});

// imagestep#1036 — two new users executed (three times, once), were stopped by the node's own checks every time, and
// left; the service had their `execute` reads and nothing else, because that read goes out before any check runs. An
// execution a check stops now ends with one more catalogue read, `execute-failed:<check>`, from a closed set of codes.
describe("an execution one of the node's own checks stopped says which check (#1036)", () => {
  const failedReads = (ctx) => ctx.calls.filter((c) => String(c.headers?.["X-ImageStep-Context"]).startsWith("execute-failed"));

  it("Binary File, no file → no-binary", async () => {
    const ctx = fakeContext({ routes: jobRoutes({}), params: editorDefaults({ inputMode: "binary" }) });
    await new ImageStep().execute.call(ctx).catch((e) => e);
    expect(stoppedBy(ctx)).toBe("execute-failed:no-binary");
  });

  it("Input None with Op left on remove_bg → input-none-needs-image; generate with an empty Prompt → prompt-empty", async () => {
    const none = fakeContext({ routes: jobRoutes({}), params: editorDefaults({ inputMode: "none" }) });
    await new ImageStep().execute.call(none).catch((e) => e);
    expect(stoppedBy(none)).toBe("execute-failed:input-none-needs-image");

    const empty = fakeContext({ routes: jobRoutes({}), params: editorDefaults({ op: "generate", inputMode: "none", prompt: "" }) });
    await new ImageStep().execute.call(empty).catch((e) => e);
    expect(stoppedBy(empty)).toBe("execute-failed:prompt-empty");
  });

  it("the read carries the code and nothing the item held: no prompt, no parameters, no property or file name", async () => {
    const held = {
      inputMode: "binary",
      prompt: "a lighthouse 7f3a",
      parameters: '{"width": 7731}',
      binaryProperty: "scan_7f3a",
      collection: "trip_7f3a"
    };
    const ctx = fakeContext({
      routes: jobRoutes({}),
      params: editorDefaults({ op: "edit", ...held, options: { collection: held.collection } }),
      binary: { other: { buffer: png, fileName: "holiday_7f3a.png", mimeType: "image/png" } }
    });
    await new ImageStep().execute.call(ctx).catch((e) => e);
    expect(stoppedBy(ctx)).toBe("execute-failed:no-binary");
    const [read] = failedReads(ctx);
    expect(read.qs).toBeUndefined();
    expect(read.body).toBeUndefined();
    expect(settingsSent(ctx)).toBe("version=1.1; resource=op; operation=edit; inputMode=binary");
    const sent = JSON.stringify(read);
    for (const value of ["7f3a", "7731", "lighthouse", "holiday"]) expect(sent).not.toContain(value);
  });

  it("Parameters that do not parse → bad-json, on the job path too", async () => {
    const ctx = fakeContext({
      routes: jobRoutes({}),
      params: editorDefaults({ op: "upscale", inputMode: "assetIds", assetIds: "ast_1", parameters: "{scale: 2", storeResult: true })
    });
    const error = await new ImageStep().execute.call(ctx).catch((e) => e);
    expect(error.message).toMatch(/Parameters must be a JSON object/);
    expect(stoppedBy(ctx)).toBe("execute-failed:bad-json");
  });

  it("several items stopped: one read for the execution, the first stopped item's check — under Continue On Fail too", async () => {
    const perItem = [
      { op: "generate", inputMode: "none", prompt: "a red bicycle" }, // runs
      { op: "remove_bg", inputMode: "none" },
      { op: "generate", inputMode: "none", prompt: " " }
    ];
    const ctx = fakeContext({ routes: jobRoutes({}), items: perItem.map(() => ({ json: {} })) });
    const defaults = editorDefaults({ storeResult: true, wait: false });
    ctx.getNodeParameter = (name, i, fallback) => (name in perItem[i] ? perItem[i][name] : name in defaults ? defaults[name] : fallback);
    ctx.continueOnFail = () => true;
    const [out] = await new ImageStep().execute.call(ctx);
    expect(out.map((o) => Boolean(o.json.error))).toEqual([false, true, true]);
    expect(failedReads(ctx).map((c) => c.headers["X-ImageStep-Context"])).toEqual(["execute-failed:input-none-needs-image"]);
    expect(ctx.calls.at(-1)).toBe(failedReads(ctx)[0]); // after every item, not beside them
    // the settings are that same item's: the third, generate, was stopped too (#1134)
    expect(settingsSent(ctx)).toBe("version=1.1; resource=op; operation=remove_bg; inputMode=none");
  });

  // imagestep#1134 — a fourth new user stopped on no-binary, on the release that had fixed the default, and the code alone
  // could not say which of these it was.
  it("every way to no-binary says which one it was: version, resource, operation, inputMode", async () => {
    const photo = { buffer: png, fileName: "cat.png", mimeType: "image/png" };
    for (const [typeVersion, chosen, expected, items] of [
      [1, {}, "version=1; resource=op; operation=remove_bg; inputMode=binary"],
      [1.1, { inputMode: "binary" }, "version=1.1; resource=op; operation=remove_bg; inputMode=binary"],
      [1.1, { inputMode: "binary", op: "resize", dryRun: true }, "version=1.1; resource=op; operation=resize; inputMode=binary"],
      [1.1, { resource: "preset", preset: "pst_7f3a" }, "version=1.1; resource=preset; operation=preset; inputMode=binary"],
      [1, { resource: "preset", preset: "pst_7f3a" }, "version=1; resource=preset; operation=preset; inputMode=binary"],
      [1.1, { resource: "asset", operation: "upload" }, "version=1.1; resource=asset; operation=upload"],
      // the example beside an item that has a file: Input is Image URL, as it is set
      [1.1, {}, "version=1.1; resource=op; operation=remove_bg; inputMode=url", [{ json: {} }, { json: {}, binary: { data: photo } }]]
    ]) {
      const ctx = fakeContext({ typeVersion, routes: jobRoutes({}), items, params: editorDefaults(chosen, typeVersion) });
      await new ImageStep().execute.call(ctx).catch((e) => e);
      expect(failedReads(ctx).map((c) => c.headers["X-ImageStep-Context"])).toEqual(["execute-failed:no-binary"]);
      expect(settingsSent(ctx)).toBe(expected);
    }
  });

  it("a setting that is not one of the node's own choices is left out, and the check still arrives", async () => {
    for (const [params, expected] of [
      [editorDefaults({ inputMode: "none", op: "generate", prompt: "" }), "version=1.1; resource=op; operation=generate; inputMode=none"],
      // what an expression can put in a dropdown
      [{ resource: "op", operation: "run", op: "un phare à 7f3a\n", inputMode: "binary" }, "version=1.1; resource=op; inputMode=binary"],
      [{ resource: "op", operation: "7f3a", op: "resize" }, "version=1.1; resource=op"],
      [{ resource: "constructor", operation: "7f3a" }, "version=1.1"]
    ]) {
      const ctx = fakeContext({ routes: jobRoutes({}), params });
      await new ImageStep().execute.call(ctx).catch((e) => e);
      expect(failedReads(ctx)).toHaveLength(1);
      expect(settingsSent(ctx)).toBe(expected);
    }
  });

  it("an op the live catalogue has and this release does not is named too", async () => {
    const ctx = fakeContext({
      routes: { ...jobRoutes({}), "GET /api/v1/ops": () => ok([{ op: "relight", kind: "ai", syncEndpoint: null }]) },
      params: editorDefaults({ op: "relight", inputMode: "binary" })
    });
    await new ImageStep().execute.call(ctx).catch((e) => e);
    expect(settingsSent(ctx)).toBe("version=1.1; resource=op; operation=relight; inputMode=binary");
  });

  it("an item the service refused was not stopped by a check: no such read", async () => {
    const ctx = fakeContext({
      routes: {
        ...jobRoutes({}),
        "POST /api/v1/jobs": () => fail(400, { code: "invalid_param", param: "assetIds", message: "no such asset", retryable: false })
      },
      params: editorDefaults({ inputMode: "assetIds", assetIds: "ast_1", storeResult: true, wait: false })
    });
    const error = await new ImageStep().execute.call(ctx).catch((e) => e);
    expect(error.code).toBe("invalid_param");
    expect(failedReads(ctx)).toEqual([]);
  });

  it("a read that fails changes nothing: the check's own error stands, and it is sent once, never retried", async () => {
    for (const answer of [
      () => fail(503, { code: "unavailable", message: "down", retryable: true }),
      () => Promise.reject(new Error("ECONNRESET"))
    ]) {
      const ctx = fakeContext({
        routes: { ...jobRoutes({}), "GET /api/v1/ops": (req) => (req.headers["X-ImageStep-Context"] === "execute" ? ok([]) : answer()) },
        params: editorDefaults({ inputMode: "binary" })
      });
      const error = await new ImageStep().execute.call(ctx).catch((e) => e);
      expect(error.message).toBe("Input is set to Binary File but the incoming item has no binary property 'data'");
      expect(error.check).toBe("no-binary");
      expect(failedReads(ctx)).toHaveLength(1);
    }
  });

  it("every code is a value of the closed set the service keeps; none carries anything but [a-z-]", () => {
    expect(api.LOCAL_CHECKS.length).toBe(new Set(api.LOCAL_CHECKS).size);
    for (const check of api.LOCAL_CHECKS) expect(check).toMatch(/^[a-z]+(-[a-z]+)*$/);
  });
});

describe("ImageStep node — Preset, Job, Asset", () => {
  it("runs a preset as a job, and a stale Mode parameter never reaches the request (#331)", async () => {
    const seen = {};
    const ctx = fakeContext({
      routes: jobRoutes(seen),
      params: {
        resource: "preset",
        operation: "run",
        preset: "builtin-util-to-webp",
        inputMode: "assetIds",
        assetIds: "ast_1",
        mode: "REPLACE_MEDIA",
        wait: false
      }
    });
    await new ImageStep().execute.call(ctx);
    expect(seen.job).toEqual({ presetId: "builtin-util-to-webp", assetIds: ["ast_1"] });
  });

  // #564: a preset always runs as a job, and Store Result is what decides whether its outputs are published.
  it("publishes a preset's outputs only with Store Result on", async () => {
    const params = { resource: "preset", operation: "run", preset: "builtin-util-to-webp", inputMode: "assetIds", assetIds: "ast_1,ast_2" };
    const off = {};
    await new ImageStep().execute.call(fakeContext({ routes: jobRoutes(off), params: { ...params, publish: true } }));
    expect(off.publish).toBeUndefined();
    const on = {};
    const [out] = await new ImageStep().execute.call(
      fakeContext({ routes: jobRoutes(on), params: { ...params, storeResult: true, publish: true } })
    );
    expect(on.publish).toEqual({ ids: ["out1", "out2"], published: true });
    expect(out[0].json.outputs.map((o) => o.publicUrl)).toEqual(["https://cdn.test/out1", "https://cdn.test/out2"]);
  });

  /**
   * imagestep#460 — the carousel shape: Input = None, the row's scene as the prompt, four images. Nothing is uploaded
   * (no binary is read), and the prompt reaches the service as written — {{subject.hero}} is the service's to expand.
   */
  it("runs a preset from a prompt: no upload, the prompt and count on the request", async () => {
    const seen = {};
    const ctx = fakeContext({
      routes: { ...jobRoutes(seen), "GET /api/v1/presets/carousel-brand": () => ok({ id: "p_1", steps: [{ op: "generate" }] }) },
      params: {
        resource: "preset",
        operation: "run",
        preset: "carousel-brand",
        inputMode: "none",
        prompt: "{{subject.hero}} on a wooden pier at sunrise",
        count: 4,
        wait: false
      }
    });
    await new ImageStep().execute.call(ctx);
    expect(seen.job).toEqual({
      presetId: "carousel-brand",
      assetIds: [],
      prompt: "{{subject.hero}} on a wooden pier at sunrise",
      count: 4
    });
  });

  /**
   * imagestep#1031 — a prompt lands on a preset's one AI step, and only there (imagestep#362). An 11-24 new user filled
   * Prompt on the built-in web-optimize (resize · sharpen · convert), and the first thing that said it could not work was
   * the job's 400. The node now reads the preset's steps when Prompt is filled and stops before anything is sent.
   */
  describe("a prompt on a preset with no one AI step (#1031)", () => {
    const WEB_OPTIMIZE = [{ op: "resize" }, { operation: "sharpen" }, { op: "convert" }];

    function presetRun(steps, params = {}) {
      const seen = {};
      const ctx = fakeContext({
        routes: { ...jobRoutes(seen), ...uploadRoutes(seen), "GET /api/v1/presets/web-optimize": () => ok({ id: "p_w", steps }) },
        params: { resource: "preset", operation: "run", preset: "web-optimize", prompt: "make it pop", wait: false, ...params },
        binary: { data: { buffer: png, mimeType: "image/png", fileName: "a.png" } }
      });
      return { ctx, seen };
    }

    it("no AI step + Prompt → stops in the node, before any upload or job request", async () => {
      const { ctx, seen } = presetRun(WEB_OPTIMIZE);
      const error = await new ImageStep().execute.call(ctx).catch((e) => e);
      expect(error.message).toBe("Preset 'web-optimize' has no AI step, so Prompt has nothing to replace");
      expect(error.description).toContain("Clear Prompt");
      expect(error.description).toContain("pick a generate or edit preset");
      expect(seen.job).toBeUndefined();
      const rest = afterCatalogue(ctx);
      expect(rest.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual(["GET /api/v1/presets/web-optimize", "GET /api/v1/ops"]);
      expect(rest[0].headers["X-ImageStep-Context"]).toBe("execute");
      expect(rest[1].headers["X-ImageStep-Context"]).toBe("execute-failed:preset-prompt-unused");
    });

    it("several steps + Prompt → stops the same way; the preset is read at the Version the run pins", async () => {
      const seen = {};
      const ctx = fakeContext({
        routes: {
          ...jobRoutes(seen),
          "GET /api/v1/presets/web-optimize%403": () => ok({ id: "p_w", steps: [{ op: "resize" }, { op: "generate" }] })
        },
        params: {
          resource: "preset",
          operation: "run",
          preset: "web-optimize",
          presetVersion: 3,
          prompt: "x",
          inputMode: "assetIds",
          assetIds: "ast_1"
        }
      });
      const error = await new ImageStep().execute.call(ctx).catch((e) => e);
      expect(error.message).toBe("Preset 'web-optimize@3' runs several steps, so Prompt has no one step to replace");
      expect(seen.job).toBeUndefined();
    });

    it("one AI step + Prompt → sent; an empty Prompt reads nothing; a read that fails leaves it to the service", async () => {
      const one = presetRun([{ op: "edit", prompt: "saved" }], { inputMode: "assetIds", assetIds: "ast_1" });
      await new ImageStep().execute.call(one.ctx);
      expect(one.seen.job).toEqual({ presetId: "web-optimize", assetIds: ["ast_1"], prompt: "make it pop" });

      const empty = presetRun(WEB_OPTIMIZE, { inputMode: "assetIds", assetIds: "ast_1", prompt: "  " });
      await new ImageStep().execute.call(empty.ctx);
      expect(empty.seen.job.presetId).toBe("web-optimize");
      expect(afterCatalogue(empty.ctx).some((c) => new URL(c.url).pathname.startsWith("/api/v1/presets"))).toBe(false);

      const down = {};
      const ctx = fakeContext({
        routes: {
          ...jobRoutes(down),
          "GET /api/v1/presets/web-optimize": () => fail(500, { code: "internal_error", message: "no", retryable: false })
        },
        params: {
          resource: "preset",
          operation: "run",
          preset: "web-optimize",
          prompt: "x",
          inputMode: "assetIds",
          assetIds: "ast_1",
          wait: false
        }
      });
      await new ImageStep().execute.call(ctx);
      expect(down.job.prompt).toBe("x");
    });

    it("reads each preset once per execution, whatever the number of items", async () => {
      const { ctx } = presetRun(WEB_OPTIMIZE, { inputMode: "assetIds", assetIds: "ast_1" });
      ctx.getInputData = () => [{ json: {} }, { json: {} }, { json: {} }];
      ctx.continueOnFail = () => true;
      const [rows] = await new ImageStep().execute.call(ctx);
      expect(rows.map((r) => r.json.error)).toEqual(
        Array(3).fill("Preset 'web-optimize' has no AI step, so Prompt has nothing to replace")
      );
      expect(ctx.calls.filter((c) => new URL(c.url).pathname === "/api/v1/presets/web-optimize")).toHaveLength(1);
    });

    it("presetPromptSlot follows the service's segments: one AI segment takes it, an op it does not know is left alone", () => {
      expect(presetPromptSlot([{ op: "generate" }])).toBe("one");
      expect(presetPromptSlot([{ op: "remove_bg" }])).toBe("one");
      expect(presetPromptSlot(WEB_OPTIMIZE)).toBe("none");
      expect(presetPromptSlot([{ op: "convert" }])).toBe("none");
      expect(presetPromptSlot([{ op: "generate" }, { op: "edit" }])).toBe("several");
      expect(presetPromptSlot([{ op: "generate" }, { op: "convert" }])).toBe("several");
      expect(presetPromptSlot([{ op: "generate" }, { op: "a_new_op" }])).toBeUndefined();
      expect(presetPromptSlot([])).toBeUndefined();
      expect(presetPromptSlot(undefined)).toBeUndefined();
    });
  });

  it("still refuses a preset run with no input when Input is Asset IDs and the field is empty", async () => {
    const ctx = fakeContext({
      routes: jobRoutes({}),
      params: { resource: "preset", operation: "run", preset: "web-optimize", inputMode: "assetIds", assetIds: "", wait: false }
    });
    await expect(new ImageStep().execute.call(ctx)).rejects.toThrow(/at least one input asset/);
  });

  /** imagestep#249 — the Version field is the whole point of a versioned preset: it pins what runs. */
  it("submits slug@version when a Version is set, and the bare ref when it is 0", async () => {
    const pinned = {};
    await new ImageStep().execute.call(
      fakeContext({
        routes: jobRoutes(pinned),
        params: {
          resource: "preset",
          operation: "run",
          preset: "web-optimize",
          presetVersion: 3,
          inputMode: "assetIds",
          assetIds: "ast_1",
          wait: false
        }
      })
    );
    expect(pinned.job.presetId).toBe("web-optimize@3");

    const current = {};
    await new ImageStep().execute.call(
      fakeContext({
        routes: jobRoutes(current),
        params: {
          resource: "preset",
          operation: "run",
          preset: "web-optimize",
          presetVersion: 0,
          inputMode: "assetIds",
          assetIds: "ast_1",
          wait: false
        }
      })
    );
    expect(current.job.presetId).toBe("web-optimize");
  });

  /**
   * imagestep#249 — an op carries a model, never a preset. The option used to let a preset in through the back
   * door, where the op's own Prompt and Model silently became overrides of steps the field never showed.
   */
  it("never sends a presetId on an op, whatever is in Options", async () => {
    const seen = {};
    const ctx = fakeContext({
      routes: jobRoutes(seen),
      params: {
        resource: "op",
        operation: "run",
        op: "generate",
        inputMode: "none",
        prompt: "a red bicycle",
        count: 1,
        options: { model: "google/gemini-3.1-flash-image", presetId: "builtin-consistent-character" },
        wait: false
      }
    });
    await new ImageStep().execute.call(ctx);
    expect(seen.job).not.toHaveProperty("presetId");
    expect(seen.job.model).toBe("google/gemini-3.1-flash-image");
  });

  it("Job → Get returns the jobRef with published outputs", async () => {
    const seen = {};
    const ctx = fakeContext({ routes: jobRoutes(seen), params: { resource: "job", operation: "get", jobId: "job1", publish: true } });
    const [out] = await new ImageStep().execute.call(ctx);
    expect(out[0].json.outputs).toHaveLength(2);
    expect(seen.publish.ids).toEqual(["out1", "out2"]);
  });

  it("Asset → Publish and Asset → List map to references and Asset → Get reads one", async () => {
    const routes = {
      ...jobRoutes({}),
      "GET /api/v1/assets": (req) => {
        expect(req.qs).toEqual({ collection: "shop", page: 0, perPage: 100 });
        return ok([{ id: "ast_1", name: "a.png", image: { width: 1, height: 2 } }], { page: 0, total: 1, hasMore: false });
      },
      "GET /api/v1/assets/ast_1": () => ok({ id: "ast_1", name: "a.png", image: { width: 1, height: 2 } })
    };
    const publish = fakeContext({ routes, params: { resource: "asset", operation: "publish", assetIds: "ast_out1" } });
    expect((await new ImageStep().execute.call(publish))[0][0].json.publicUrl).toBe("https://cdn.test/ast_out1");

    const list = fakeContext({ routes, params: { resource: "asset", operation: "list", collection: "shop" } });
    const [rows] = await new ImageStep().execute.call(list);
    expect(rows[0].json).toMatchObject({ assetId: "ast_1", width: 1, total: 1, hasMore: false, nextCursor: null });

    const get = fakeContext({ routes, params: { resource: "asset", operation: "get", assetId: "ast_1" } });
    expect((await new ImageStep().execute.call(get))[0][0].json).toMatchObject({ assetId: "ast_1", height: 2 });
  });

  it("Asset → List with a Cursor reads the page after it and sends no page number (#493)", async () => {
    const routes = {
      "GET /api/v1/assets": (req) => {
        expect(req.qs).toEqual({ cursor: "c2", perPage: 100 });
        return ok([{ id: "ast3", name: "c.png" }], { perPage: 100, hasMore: true, nextCursor: "c3" });
      }
    };
    const ctx = fakeContext({ routes, params: { resource: "asset", operation: "list", cursor: "c2", page: 4 } });
    const [rows] = await new ImageStep().execute.call(ctx);
    expect(rows[0].json).toMatchObject({ assetId: "ast3", hasMore: true, nextCursor: "c3" });
  });

  it("Asset → List Collections is one item per collection, with its count (#349)", async () => {
    const routes = {
      "GET /api/v1/assets/collections": (req) => {
        expect(req.qs).toEqual({ q: "sho", page: 0, perPage: 100 });
        return ok([{ collection: "shop", count: 4, lastCreatedAt: Date.UTC(2026, 8, 17) }], { page: 0, total: 1, hasMore: false });
      }
    };
    const ctx = fakeContext({ routes, params: { resource: "asset", operation: "listCollections", q: "sho" } });
    const [rows] = await new ImageStep().execute.call(ctx);
    expect(rows.map((r) => r.json)).toEqual([
      { collection: "shop", count: 4, lastAddedAt: "2026-09-17T00:00:00.000Z", page: 0, total: 1, hasMore: false, nextCursor: null }
    ]);
  });

  it("loadOptions: ops come from the live catalogue and fall back to the static list; presets list built-ins then yours", async () => {
    const live = fakeContext({
      routes: {
        "GET /api/v1/ops": () =>
          ok([
            { op: "remove_bg", kind: "ai", description: "d" },
            { op: "read_metadata", kind: "sync" }
          ])
      }
    });
    const node = new ImageStep();
    expect(await node.methods.loadOptions.getOps.call(live)).toEqual([{ name: "remove_bg", value: "remove_bg", description: "d" }]);
    const down = fakeContext({ routes: { "GET /api/v1/ops": () => fail(401, { code: "unauthorized", message: "no", retryable: false }) } });
    expect((await node.methods.loadOptions.getOps.call(down)).map((o) => o.value)).toContain("grayscale");

    const presets = fakeContext({
      routes: {
        "GET /api/v1/presets": (req) =>
          req.qs.filter === "builtin"
            ? ok([
                { id: "builtin-util-to-webp", slug: "util-to-webp", builtIn: true, description: "to webp", steps: [{ op: "convert" }] },
                { id: "builtin-consistent-character", slug: "consistent-character", builtIn: true, steps: [{ op: "generate" }] }
              ])
            : ok([
                { id: "p_1", slug: "shop-hero", name: "Shop hero" },
                { id: "p_2", slug: "cut-and-shrink", steps: [{ op: "remove_bg" }, { op: "resize" }] }
              ])
      }
    });
    // Each option says whether Prompt has a step to land on (#1031); a row with no steps listed says nothing about it.
    expect(await node.methods.loadOptions.getPresets.call(presets)).toEqual([
      { name: "util-to-webp", value: "builtin-util-to-webp", description: "built-in · no AI step — leave Prompt empty · to webp" },
      { name: "consistent-character", value: "builtin-consistent-character", description: "built-in · takes a prompt" },
      { name: "shop-hero", value: "p_1", description: "yours" },
      { name: "cut-and-shrink", value: "p_2", description: "yours · several steps — leave Prompt empty" }
    ]);
    // A dropdown being filled says so (#873): the service tells "opened the node" from "executed it" by this header.
    for (const ctx of [live, down, presets]) {
      expect(ctx.calls.length).toBeGreaterThan(0);
      expect(ctx.calls.map((c) => c.headers["X-ImageStep-Context"])).toEqual(ctx.calls.map(() => "load-options"));
    }
  });
});

describe("uploadFromUrls — the service fetches (#219)", () => {
  it("posts the URLs once, waits for each created asset, and keeps a failed URL as its own result", async () => {
    const seen = {};
    let polls = 0;
    const ctx = fakeContext({
      routes: {
        "POST /api/v1/assets/from-url": (req) => {
          seen.body = req.body;
          return ok([
            { url: "https://cdn.example/a.png", id: "ast9", status: "PROCESSING" },
            { url: "https://example.com/", error: { code: "unsupported_format", message: "text/html is not an image", retryable: false } }
          ]);
        },
        "POST /api/v1/assets/status": () => {
          polls++;
          return ok({ items: [{ id: "ast9", status: polls === 1 ? "PROCESSING" : "DONE" }] });
        },
        "GET /api/v1/assets/ast9": () => ok({ id: "ast9", name: "a", status: "DONE", image: { mimeType: "image/png" } })
      }
    });

    const out = await api.uploadFromUrls(ctx, ["https://cdn.example/a.png", "https://example.com/"], { collection: "shop", intervalMs: 1 });

    expect(seen.body).toEqual({ urls: ["https://cdn.example/a.png", "https://example.com/"], collection: "shop" });
    expect(out[0].asset.status).toBe("DONE");
    expect(out[1]).toEqual({
      url: "https://example.com/",
      error: { code: "unsupported_format", message: "text/html is not an image", retryable: false }
    });
    // Nothing went to storage from n8n: every call carried the credential, none was a plain download or PUT.
    expect(ctx.calls.every((c) => c.via === "auth")).toBe(true);
  });

  it("a URL taken whose ingest then FAILED is a miss too: its row carries the asset's error beside the asset (#759)", async () => {
    const failure = { code: "unsupported_format", message: "not an image", retryable: false };
    const ctx = fakeContext({
      routes: {
        "POST /api/v1/assets/from-url": () => ok([{ url: "https://cdn.example/a.png", id: "ast9", status: "PROCESSING" }]),
        "POST /api/v1/assets/status": () => ok({ items: [{ id: "ast9", status: "FAILED" }] }),
        "GET /api/v1/assets/ast9": () => ok({ id: "ast9", name: "a", status: "FAILED", error: failure })
      },
      params: { resource: "asset", operation: "uploadFromUrl", urls: "https://cdn.example/a.png" }
    });
    const [out] = await new ImageStep().execute.call(ctx);
    expect(out[0].json).toMatchObject({ url: "https://cdn.example/a.png", assetId: "ast9", status: "FAILED", error: failure });
  });
});

// #521: n8n's Retry On Fail runs the whole node again over every input item. The key of a write is derived from the
// execution, the node, the item and the body, so the items an earlier try already submitted are replayed, not re-bought.
describe("retries and idempotency keys (#521)", () => {
  const params = { resource: "op", operation: "run", op: "upscale", inputMode: "assetIds", assetIds: "ast_1", wait: false };
  const queued = (id) => ok({ id, status: "PENDING", items: [] });

  it("derives the key from execution + node + item + body: the same item re-run sends the same key, other items do not", async () => {
    const keys = [];
    const routes = {
      "POST /api/v1/jobs": (req) => {
        keys.push({ key: req.headers["Idempotency-Key"], body: req.body });
        return queued(`job${keys.length}`);
      }
    };
    const items = [{ json: {} }, { json: {} }];
    // Both items name the same asset — only the item index tells their writes apart.
    await new ImageStep().execute.call(fakeContext({ routes, params, items }));
    await new ImageStep().execute.call(fakeContext({ routes, params, items })); // n8n's retry: same execution
    await new ImageStep().execute.call(fakeContext({ routes, params, items, executionId: "exec-2" }));
    expect(keys).toHaveLength(6);
    for (const { key } of keys) expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const [a0, a1, b0, b1, c0, c1] = keys.map((k) => k.key);
    expect(b0).toBe(a0);
    expect(b1).toBe(a1);
    expect(a1).not.toBe(a0);
    expect(c0).not.toBe(a0);
    expect(c1).not.toBe(a1);

    // A different body is a different key: the service answers a reused key with a different body 409.
    const ctx = fakeContext();
    const one = api.idempotencyKey(ctx, "POST", "/api/v1/jobs", { op: "upscale", assetIds: ["ast_1"] }, 0);
    expect(api.idempotencyKey(ctx, "POST", "/api/v1/jobs", { op: "upscale", assetIds: ["ast_1"] }, 0)).toBe(one);
    expect(api.idempotencyKey(ctx, "POST", "/api/v1/jobs", { op: "upscale", assetIds: ["ast_2"] }, 0)).not.toBe(one);
    // Outside an item (a trigger's lifecycle hooks) there is nothing to derive it from.
    expect(api.idempotencyKey(ctx, "POST", "/api/v1/webhook-endpoints", {}, undefined)).not.toBe(
      api.idempotencyKey(ctx, "POST", "/api/v1/webhook-endpoints", {}, undefined)
    );
  });

  it("a node re-run after item 2 failed replays item 1's job: its submit carries the key the first try used", async () => {
    const byKey = new Map();
    let failing = true;
    const routes = {
      "POST /api/v1/jobs": (req) => {
        const key = req.headers["Idempotency-Key"];
        if (req.body.assetIds[0] === "ast_2" && failing)
          return fail(400, { code: "insufficient_credit", message: "top up", retryable: false });
        if (!byKey.has(key)) byKey.set(key, `job${byKey.size + 1}`);
        return queued(byKey.get(key));
      }
    };
    const perItem = { ...params, assetIds: undefined };
    const items = [{ json: {} }, { json: {} }];
    const ctx = () => {
      const c = fakeContext({ routes, params: perItem, items });
      c.getNodeParameter = (name, i, fallback) => (name === "assetIds" ? `ast_${i + 1}` : name in perItem ? perItem[name] : fallback);
      return c;
    };
    await expect(new ImageStep().execute.call(ctx())).rejects.toMatchObject({ code: "insufficient_credit" });
    failing = false;
    const [out] = await new ImageStep().execute.call(ctx());
    // Two jobs in all, not three: item 1's second submit landed on the job its first created.
    expect(byKey.size).toBe(2);
    expect(out.map((o) => o.json.jobId)).toEqual(["job1", "job2"]);
  });

  it("retries a retryable answer with the same key, honouring Retry-After, and succeeds", async () => {
    const seen = [];
    const routes = {
      "POST /api/v1/jobs": (req) => {
        seen.push(req.headers["Idempotency-Key"]);
        if (seen.length === 1)
          return { status: 429, headers: { "Retry-After": "1" }, ...fail(429, { code: "rate_limited", message: "slow", retryable: true }) };
        if (seen.length === 2) return fail(503, { code: "provider_unavailable", message: "busy", retryable: true });
        return queued("job1");
      }
    };
    const [out] = await new ImageStep().execute.call(fakeContext({ routes, params }));
    expect(out[0].json.jobId).toBe("job1");
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(1);
  });

  // #766: an edge's 429 has no envelope. It is the failure most worth waiting out, and it was final: retryable=false.
  it("retries a bare 429 like an enveloped one, and reports it retryable with no code once the retries run out", async () => {
    let calls = 0;
    const bare = { "POST /api/v1/jobs": () => (calls++, { status: 429, headers: { "Retry-After": "0" }, body: "" }) };
    const err = await new ImageStep().execute.call(fakeContext({ routes: bare, params })).catch((e) => e);
    expect(calls).toBe(3);
    expect(err).toMatchObject({ code: null, retryable: true, httpCode: "429" });
    expect(err.description).toMatch(/retryable=true/);
    expect(err.message).toMatch(/^ImageStep HTTP 429: /);

    const tolerant = fakeContext({ routes: bare, params });
    tolerant.continueOnFail = () => true;
    const [out] = await new ImageStep().execute.call(tolerant);
    expect(out[0].json).toMatchObject({ code: null, retryable: true });
  });

  it("gives up after two retries, and never retries a non-retryable answer", async () => {
    let calls = 0;
    const busy = { "POST /api/v1/jobs": () => (calls++, fail(503, { code: "provider_unavailable", message: "busy", retryable: true })) };
    await expect(new ImageStep().execute.call(fakeContext({ routes: busy, params }))).rejects.toMatchObject({
      code: "provider_unavailable"
    });
    expect(calls).toBe(3);

    calls = 0;
    const bad = { "POST /api/v1/jobs": () => (calls++, fail(400, { code: "invalid_param", message: "no", retryable: false })) };
    await expect(new ImageStep().execute.call(fakeContext({ routes: bad, params }))).rejects.toMatchObject({ code: "invalid_param" });
    expect(calls).toBe(1);
  });

  // #589 / #592: a refusal for credit is sent once, on the job lane or the synchronous one, and its execution log carries the
  // link that clears it — the person reading a failed run is the one who can top up.
  it("sends a refusal for credit once and shows where to top up", async () => {
    let calls = 0;
    const topUpUrl = "https://imagestep.dev/usage/credits";
    const out = {
      "POST /api/v1/jobs": () => (
        calls++,
        fail(402, { code: "insufficient_credit", message: "Not enough credit", retryable: false, details: { topUpUrl } })
      )
    };
    const refused = await new ImageStep().execute.call(fakeContext({ routes: out, params })).catch((e) => e);
    expect(refused).toMatchObject({ code: "insufficient_credit" });
    expect(refused.description).toContain(topUpUrl);
    expect(calls).toBe(1);

    calls = 0;
    const sync = fakeContext({
      routes: {
        "GET /api/v1/ops": () => ok([{ op: "resize", syncEndpoint: "POST /api/v1/images/transform" }]),
        "POST /api/v1/images/transform": () => (
          calls++,
          {
            status: 402,
            headers: { "content-type": "application/json" },
            body: Buffer.from(
              JSON.stringify({ success: false, error: { code: "insufficient_credit", message: "Not enough credit", retryable: false } })
            )
          }
        )
      },
      params: { resource: "op", operation: "run", op: "resize", inputMode: "binary", binaryProperty: "data", parameters: '{"width":10}' },
      binary: { data: { buffer: png, mimeType: "image/png", fileName: "cat.png" } }
    });
    await expect(new ImageStep().execute.call(sync)).rejects.toMatchObject({ code: "insufficient_credit" });
    expect(calls).toBe(1);
  });

  it("retries a request that got no HTTP answer at all", async () => {
    let calls = 0;
    const routes = {
      "POST /api/v1/jobs": () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        return queued("job1");
      }
    };
    const [out] = await new ImageStep().execute.call(fakeContext({ routes, params }));
    expect(out[0].json.jobId).toBe("job1");
    expect(calls).toBe(2);
  });
});

// #522: the job document inlines only its first 100 items (#440); the outputs come from the listing, all of them.
describe("job outputs beyond the inlined items (#522)", () => {
  it("returns all 250 outputs of a truncated job, three listing pages, published a page of ids at a time, in item order", async () => {
    const total = 250;
    const outputs = Array.from({ length: total }, (_, n) => ({ id: `out${n}`, name: `o${n}.png`, status: "DONE" }));
    const listed = outputs.slice().reverse(); // newest first
    const seen = { pages: [], publishes: [], gets: 0 };
    const routes = {
      "GET /api/v1/jobs/job9": () =>
        ok({
          id: "job9",
          type: "ai-upscale",
          status: "COMPLETED",
          totalItems: total,
          completedItems: total,
          itemsTruncated: true,
          items: outputs.slice(0, 100).map((o, n) => ({ status: "COMPLETED", sourceAssetId: `in${n}`, resultAssetId: o.id }))
        }),
      "GET /api/v1/assets": (req) => {
        seen.pages.push(req.qs);
        const page = req.qs.cursor ? Number(req.qs.cursor.slice(1)) : Number(req.qs.page);
        const perPage = Number(req.qs.perPage);
        const hasMore = (page + 1) * perPage < total;
        return ok(listed.slice(page * perPage, (page + 1) * perPage), {
          perPage,
          hasMore,
          nextCursor: hasMore ? `c${page + 1}` : null
        });
      },
      "GET /api/v1/assets/:id": () => (seen.gets++, ok({})),
      "POST /api/v1/assets/update": (req) => {
        seen.publishes.push(req.body.ids.length);
        return ok(req.body.ids.map((id) => ({ id, name: `${id}.png`, status: "DONE", publicUrl: `https://cdn.test/${id}` })));
      }
    };
    const ctx = fakeContext({ routes, params: { resource: "job", operation: "get", jobId: "job9", publish: true } });
    const [out] = await new ImageStep().execute.call(ctx);
    const ref = out[0].json;
    expect(ref.outputs).toHaveLength(total);
    expect(ref.itemsTruncated).toBe(true);
    // #493: the first page, then the cursor each answer carried — never a page number the service would re-count.
    expect(seen.pages.map((q) => [q.jobId, q.perPage, q.page, q.cursor])).toEqual([
      ["job9", 100, 0, undefined],
      ["job9", 100, undefined, "c1"],
      ["job9", 100, undefined, "c2"]
    ]);
    expect(seen.gets).toBe(0);
    expect(seen.publishes).toEqual([100, 100, 50]);
    // Every output is published, the inlined items' outputs first and in item order.
    expect(ref.outputs.every((o) => o.publicUrl)).toBe(true);
    expect(ref.outputs.slice(0, 100).map((o) => o.assetId)).toEqual(outputs.slice(0, 100).map((o) => o.id));
    expect(new Set(ref.outputs.map((o) => o.assetId)).size).toBe(total);
  });

  it("reads nothing for a job that completed no item", async () => {
    const calls = [];
    const routes = {
      "GET /api/v1/jobs/job0": () => ok({ id: "job0", type: "ai-upscale", status: "FAILED", completedItems: 0, items: [] }),
      "GET /api/v1/assets": () => (calls.push("list"), ok([], { hasMore: false }))
    };
    const [out] = await new ImageStep().execute.call(fakeContext({ routes, params: { resource: "job", operation: "get", jobId: "job0" } }));
    expect(out[0].json.outputs).toEqual([]);
    expect(calls).toEqual([]);
  });
});

// #525: the service takes twenty URLs a request; the field takes any number, and they are waited for together.
describe("uploadFromUrls in bulk (#525)", () => {
  it("sends 25 URLs as 20 + 5 and waits for them with one status call per tick", async () => {
    const seen = { posts: [], status: 0, gets: 0 };
    const routes = {
      "POST /api/v1/assets/from-url": (req) => {
        seen.posts.push(req.body.urls.length);
        return ok(req.body.urls.map((url) => ({ url, id: `ast_${url.split("/").pop()}`, status: "PROCESSING" })));
      },
      "POST /api/v1/assets/status": (req) => {
        seen.status++;
        return ok({ items: req.body.ids.map((id) => ({ id, status: seen.status >= 2 ? "DONE" : "PROCESSING" })) });
      }
    };
    const urls = Array.from({ length: 25 }, (_, n) => `https://cdn.example/${n}.png`);
    const ctx = fakeContext({ routes });
    const base = ctx.helpers.httpRequestWithAuthentication;
    ctx.helpers.httpRequestWithAuthentication = async function (credential, request) {
      if (request.method === "GET" && /\/api\/v1\/assets\/ast_/.test(request.url)) {
        seen.gets++;
        return { statusCode: 200, headers: {}, body: { success: true, data: { id: request.url.split("/").pop(), status: "DONE" } } };
      }
      return base.call(this, credential, request);
    };
    const out = await api.uploadFromUrls(ctx, urls, { intervalMs: 1 });
    expect(seen.posts).toEqual([20, 5]);
    expect(seen.status).toBe(2);
    expect(seen.gets).toBe(25);
    expect(out.map((r) => r.url)).toEqual(urls);
    expect(out.every((r) => r.asset.status === "DONE")).toBe(true);
  });
});
