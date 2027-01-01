import { NodeConnectionTypes, NodeOperationError } from "n8n-workflow";
import type {
  IDataObject,
  IExecuteFunctions,
  ILoadOptionsFunctions,
  INodeExecutionData,
  INodePropertyOptions,
  INodeType,
  INodeTypeDescription
} from "n8n-workflow";
import * as api from "../../lib/api";
import type { Failure } from "../../lib/api";
import { INPUT_OPTIONAL_OPS, NEEDS_IMAGE_OPS, PROMPT_REQUIRED_OPS, STATIC_OPS, presetPromptSlot, toOpOptions } from "../../lib/ops";
import { assetRef, buildOpJobBody, buildPresetJobBody, jobRef, normaliseIds, parseParameters, pinVersion } from "../../lib/refs";
import type { Job, JobBody } from "../../lib/refs";
import { INPUT_MODES, OPERATIONS, RESOURCES, properties } from "./description";

const MAIN = (NodeConnectionTypes && NodeConnectionTypes.Main) || "main";

/**
 * How many input items run at once (#523, #820): as many as one account gets of a prod node's synchronous lane — its 4
 * slots less the one `api.sync.reserve` keeps for accounts with nothing in flight (the service's application.yml) — the
 * CLI `image` group's default too. One more would hear 429 on every batch that fills the node; one fewer would leave a
 * slot the account has unused. Only a synchronous op actually runs three-wide: every other item — a job, an upload, a
 * preset — takes {@link serialLane} one at a time, because a job item holds one of the account's few open waits
 * (contract §5.1) for up to its Wait Seconds, and a job is already where the service does the batching.
 */
export const ITEM_CONCURRENCY = 3;

/** The photo Image URL starts on: the field's own default, read from the description so that there is one copy. */
const EXAMPLE_IMAGE_URL = String(properties.find((p) => p.name === "imageUrl")?.default);

/** Thrown for an item that was still queued when another item failed the node: it never ran, so it has no row. */
const NOT_STARTED = Symbol("not started");

/** What the Preset list says about where a prompt lands, by {@link presetPromptSlot}. */
const PROMPT_NOTES: Record<string, string> = {
  one: "takes a prompt",
  none: "no AI step — leave Prompt empty",
  several: "several steps — leave Prompt empty"
};

/** What the items of one execution share: the op catalogue, read once, and the one-at-a-time lane. */
interface Lanes {
  syncEndpoints: () => Promise<Record<string, string | null>>;
  /** A preset's steps at the version a run pins, read once per execution (#1031); null when it could not be read. */
  presetSteps: (ref: string) => Promise<api.Preset["steps"] | null>;
  serial: <T>(fn: () => Promise<T>) => Promise<T>;
  halted: boolean;
  /** The binary property an item's image was taken from in place of the example image ({@link itemInput}). */
  insteadOfExample: string | null;
  /** Outputs whose image could not be fetched back, and why the first could not ({@link withImages}). */
  imagesMissing: { count: number; reason: string } | null;
}

/** Where one item's image comes from: Input, with the example image already settled ({@link itemInput}). */
interface ItemInput {
  mode: "binary" | "url" | "assetIds" | "none";
  /** Binary File: the property to read. */
  property: string;
  /** Image URL: the address to fetch. */
  url: string;
}

/** A node parameter of the current item, typed by its fallback. */
interface Param {
  (name: string, fallback: string): string;
  (name: string, fallback: number): number;
  (name: string, fallback: boolean): boolean;
  <T = unknown>(name: string, fallback?: T): T;
}

/**
 * ImageStep — the image step for your automations. One node: Asset (upload · get · list ·
 * publish), Operation (run one atomic op), Preset (run a saved pipeline), Job (get · wait).
 * Talks to the public REST API only (the `api-key-accessible` group), through n8n's own HTTP
 * helpers; outputs are references (`assetRef` / `jobRef`) with an optional binary download.
 */
export class ImageStep implements INodeType {
  description: INodeTypeDescription = {
    displayName: "ImageStep",
    name: "imageStep",
    icon: "file:imagestep.svg",
    group: ["transform"],
    // 1.1 starts Input on Image URL with an example filled in; 1 keeps Binary File (description.ts, `opInputMode`).
    version: [1, 1.1],
    defaultVersion: 1.1,
    subtitle: '={{ $parameter["operation"] + ": " + $parameter["resource"] }}',
    description: "Generate, edit, remove background, upscale, resize and convert images — the image step for your automations",
    defaults: { name: "ImageStep" },
    inputs: [MAIN],
    outputs: [MAIN],
    usableAsTool: true,
    credentials: [{ name: api.CREDENTIAL, required: true }],
    properties
  };

  methods = {
    loadOptions: {
      /** Live op catalogue (`GET /api/v1/ops`), static list when the request fails. */
      async getOps(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
        try {
          const options = toOpOptions(await api.listOps(this, "load-options"));
          return options.length ? options : toOpOptions(STATIC_OPS);
        } catch {
          return toOpOptions(STATIC_OPS);
        }
      },
      /**
       * Built-in presets first, then the account's own; value = id, label = slug. Each says whether it takes a prompt
       * (#1031): a new user who filled Prompt on a utility preset learned only from the job's 400 that it has no AI step.
       */
      async getPresets(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
        const presets = await api.listPresets(this);
        return presets.map((p) => ({
          name: p.slug || p.name || p.id,
          value: p.id,
          description: [p.builtIn ? "built-in" : "yours", PROMPT_NOTES[presetPromptSlot(p.steps) ?? ""], p.description]
            .filter(Boolean)
            .join(" · ")
        }));
      }
    }
  };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData();
    const resource = this.getNodeParameter("resource", 0) as string;
    const operation = this.getNodeParameter("operation", 0) as string;
    // Per execution, not per item (#523): the op catalogue is read once — it was one `GET /api/v1/ops` per item. And
    // read first, whatever the node is set to and before any check of its own (#873): this read, marked `execute`, is
    // the trace an execution leaves on the service even when it then stops inside n8n — an item with no file stops
    // before anything else is sent (#852). It runs beside the items, never in their way: a catalogue that cannot be
    // read only sends op:run down the job path, as before.
    const catalogue = api.syncEndpoints(this, "execute");
    catalogue.catch(() => {}); // settled below; an item that never asks for it must not leave a rejection unhandled
    const presetReads = new Map<string, Promise<api.Preset["steps"] | null>>();
    const lanes: Lanes = {
      syncEndpoints: () => catalogue,
      presetSteps: (ref) => {
        if (!presetReads.has(ref)) {
          presetReads.set(
            ref,
            api.getPreset(this, ref, "execute").then(
              (preset) => preset?.steps ?? null,
              () => null
            )
          );
        }
        return presetReads.get(ref) as Promise<api.Preset["steps"] | null>;
      },
      serial: serialLane(),
      // Set by the failing item itself, before its turn on the serial lane passes to the next one.
      halted: false,
      insteadOfExample: null,
      imagesMissing: null
    };
    const results: INodeExecutionData[][] = new Array(items.length);
    let failure = null as Failure | null;
    // The first item (in item order) one of the node's own checks stopped, Continue On Fail or not (#1036).
    let stopped = null as { item: number; check: api.LocalCheck } | null;
    let next = 0;

    // A pool of ITEM_CONCURRENCY workers over the items; the output keeps item order and each row's pairedItem.
    const worker = async () => {
      while (!failure && !lanes.halted && next < items.length) {
        const i = next++;
        try {
          results[i] = (await runOne(this, resource, operation, i, lanes)).map((item) => ({ ...item, pairedItem: { item: i } }));
        } catch (error) {
          if (error === NOT_STARTED) continue;
          const check = (error as Failure).check;
          if (check && (!stopped || i < stopped.item)) stopped = { item: i, check };
          if (this.continueOnFail()) {
            const failed = error as Failure;
            // Wait Seconds ran out (#570): the job is still running, so the row is its handle, flagged `timedOut` — the
            // field to branch on before Job → Wait — rather than an error row that reads like a failed job.
            const handle = failed.timedOut && failed.job ? { ...jobRef(failed.job), timedOut: true } : {};
            results[i] = [
              {
                json: {
                  ...handle,
                  error: failed.message,
                  // An API answer with no error envelope has no code (#766); a failure this node raised has internal_error.
                  code: failed.timedOut ? null : (failed.code ?? (failed.httpCode ? null : "internal_error")),
                  param: failed.param ?? null,
                  retryable: failed.retryable ?? false
                },
                pairedItem: { item: i }
              }
            ];
            continue;
          }
          const failed = error as Failure;
          if (failed.itemIndex === undefined) failed.itemIndex = i;
          // No new item starts after a failure; of the items already running, the first one to fail is reported. Another
          // worker may have set `failure` while this item ran, so it is read again rather than narrowed by the loop test.
          const earlier = failure as Failure | null;
          if (!earlier || failed.itemIndex < (earlier.itemIndex as number)) failure = failed;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(ITEM_CONCURRENCY, items.length) }, worker));
    const ops = await catalogue.catch(() => ({})); // the execution ends with its read answered, a local failure included
    // That read went out before any check ran, so it cannot say what stopped the execution: one more does, with the
    // check's code and what the node was set to for that item (#1134) — once per execution, however many items stopped
    // (#1036): the first of them in item order, whichever of the items running side by side failed first.
    if (stopped) await api.reportLocalFailure(this, stopped.check, nodeSettings(this, resource, operation, stopped.item, Object.keys(ops)));
    if (failure) throw failure;
    if (lanes.insteadOfExample) {
      // Said in the output panel, not kept quiet: Input reads Image URL, and what ran was the previous node's file.
      this.addExecutionHints?.({
        message: `Image URL is still the example, so the file in '${lanes.insteadOfExample}' was processed instead. Set Input to Binary File to keep it that way.`,
        type: "info",
        location: "outputPane"
      });
    }
    if (lanes.imagesMissing) {
      const { count, reason } = lanes.imagesMissing;
      this.addExecutionHints?.({
        message: `${count === 1 ? "One result has" : `${count} results have`} no image here: ${reason}. The job ran and the result is in your ImageStep account, under the asset ID in this output. Running the node again would make, and charge for, a new one.`,
        type: "warning",
        location: "outputPane"
      });
    }
    return [results.flat().filter(Boolean)];
  }
}

/**
 * What the node is set to for item `i`, for {@link api.reportLocalFailure}: the node's own choices only, so a value an
 * expression put in a dropdown is never sent. `ops` is the live catalogue's, which may know an op this release does not.
 * It reads no field that {@link runOne} had not read for this item before the check stopped it, so it cannot fail where
 * that did not.
 */
function nodeSettings(ctx: IExecuteFunctions, resource: string, operation: string, i: number, ops: string[]): api.NodeSettings {
  const version = String(ctx.getNode().typeVersion);
  if (!RESOURCES.some((o) => o.value === resource)) return { version };
  const oneOf = (value: unknown, known: unknown[]) => (known.includes(value) ? String(value) : undefined);
  if (!OPERATIONS[resource].some((o) => o.value === operation)) return { version, resource };
  if (resource === "asset" || resource === "job") return { version, resource, operation };
  return {
    version,
    resource,
    operation: resource === "op" ? oneOf(ctx.getNodeParameter("op", i), [...STATIC_OPS.map((o) => o.op), ...ops]) : "preset",
    inputMode: oneOf(ctx.getNodeParameter("inputMode", i, "binary"), INPUT_MODES)
  };
}

/** A one-at-a-time queue: `run(fn)` starts `fn` once every earlier `fn` has settled, in call order. */
function serialLane(): Lanes["serial"] {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };
}

/**
 * Where item `i`'s image comes from. Input as it is set, except while Image URL still holds the example (imagestep#1119):
 * the example is there so that a first Execute has something to work on, never to stand in for an image the workflow does
 * have. So when the previous node outputs files, the item's own file is what runs — `data`, else its first image — and an
 * item without one stops instead of putting the example's result among the others'. And an op that draws from a prompt
 * (generate) runs as Input None does.
 */
function itemInput(ctx: IExecuteFunctions, i: number, op: string | null, lanes: Lanes): ItemInput {
  const mode = ctx.getNodeParameter("inputMode", i, "binary") as ItemInput["mode"];
  const input: ItemInput = { mode, property: "", url: "" };
  if (mode === "binary") return { ...input, property: ctx.getNodeParameter("binaryProperty", i, "data") as string };
  if (mode !== "url") return input;

  const url = String(ctx.getNodeParameter("imageUrl", i, "") ?? "").trim();
  if (url === EXAMPLE_IMAGE_URL) {
    const items = ctx.getInputData();
    const files = items[i]?.binary ?? {};
    const names = Object.keys(files);
    if (names.length) {
      const property = files.data ? "data" : (names.find((name) => files[name].mimeType?.startsWith("image/")) ?? names[0]);
      lanes.insteadOfExample ??= property;
      return { ...input, mode: "binary", property };
    }
    if (op && INPUT_OPTIONAL_OPS.includes(op)) return { ...input, mode: "none" };
    if (items.some((item) => Object.keys(item.binary ?? {}).length)) {
      throw api.localCheck(
        new NodeOperationError(ctx.getNode(), "This item has no file, though others from the previous node do", {
          itemIndex: i,
          description:
            "Image URL is still the example, which never stands in for a missing file. Set Input to Binary File and check why the previous node output no file for this item, or put this item's own address in Image URL."
        }),
        "no-binary"
      );
    }
  }
  if (!/^https?:\/\/\S+$/i.test(url)) {
    throw api.localCheck(
      new NodeOperationError(
        ctx.getNode(),
        url
          ? `Image URL takes one public http(s) address, but got: ${url.length > 60 ? `${url.slice(0, 60)}…` : url}`
          : "Image URL is empty",
        {
          itemIndex: i,
          description:
            "Put the address of one image in Image URL. If it is an expression, check that it resolves to an address for this item. For several addresses at once, use Asset → Upload From URL. For a file the previous node outputs, set Input to Binary File."
        }
      ),
      "image-url-invalid"
    );
  }
  return { ...input, url };
}

/** One input item → zero or more output items ({ json, binary? }). A synchronous op runs as is; the rest queue. */
async function runOne(ctx: IExecuteFunctions, resource: string, operation: string, i: number, lanes: Lanes): Promise<INodeExecutionData[]> {
  const op = resource === "op" ? (ctx.getNodeParameter("op", i) as string) : null;
  const takesImage = (resource === "op" || resource === "preset") && operation === "run";
  const input: ItemInput = takesImage ? itemInput(ctx, i, op, lanes) : { mode: "none", property: "", url: "" };
  if (op !== null && operation === "run") {
    // Input None on an op that needs an image stops here, whatever Store Result and Dry Run say (#901): the job could
    // only be refused for its missing asset id, which said nothing to someone who meant to draw from a prompt.
    if (input.mode === "none" && NEEDS_IMAGE_OPS.includes(op)) {
      throw api.localCheck(
        new NodeOperationError(ctx.getNode(), `Input is set to None, but '${op}' works on an image you give it`, {
          itemIndex: i,
          description:
            "To draw an image from text, set Op to generate and put the text in Prompt. To process an image, set Input to Image URL (an image on the web), Binary File (a file the previous node outputs) or Asset IDs (images already in ImageStep)."
        }),
        "input-none-needs-image"
      );
    }
    // An empty Prompt is the same kind of request (#901): the service refuses generate and edit without one. Most often it
    // is an expression that resolved to nothing for this item, so the hint names the field a Chat Trigger puts its text in.
    if (PROMPT_REQUIRED_OPS.includes(op) && !String(ctx.getNodeParameter("prompt", i, "") ?? "").trim()) {
      throw api.localCheck(
        new NodeOperationError(ctx.getNode(), `Prompt is empty, and '${op}' needs one`, {
          itemIndex: i,
          description:
            "Put the text in Prompt — what to draw, or the edit instruction. If Prompt is an expression, check that it resolves to text for this item: after a Chat Trigger, the message is {{ $json.chatInput }}."
        }),
        "prompt-empty"
      );
    }
    if (!ctx.getNodeParameter("storeResult", i, false) && !ctx.getNodeParameter("dryRun", i, false)) {
      // An item with no file stops here (#852): nothing it could run needs the service, so the execution's catalogue
      // read, sent before any item started (#873), is all that reaches it.
      if (input.mode === "binary" && !INPUT_OPTIONAL_OPS.includes(op)) api.requireBinary(ctx, i, input.property, "op");
      // Store Result off (the default) means: transform the image we were handed and give the result straight back. No
      // asset, no publish, no polling — and, crucially, nothing of the customer's is made world-readable just so the
      // workflow can read its own output, which is what the job path had to do (publish → fetch from the CDN).
      const sync = await runSyncOp(ctx, i, op, input, lanes);
      if (sync) return sync;
    }
  }
  return lanes.serial(async () => {
    if (lanes.halted) throw NOT_STARTED; // an earlier item failed the node while this one waited its turn
    try {
      return await runQueued(ctx, resource, operation, i, input, lanes);
    } catch (error) {
      if (!ctx.continueOnFail()) lanes.halted = true;
      throw api.asNodeError(ctx, error, i);
    }
  });
}

/** Everything that is not a synchronous op: uploads, jobs, presets, reads. */
async function runQueued(
  ctx: IExecuteFunctions,
  resource: string,
  operation: string,
  i: number,
  input: ItemInput,
  lanes: Lanes
): Promise<INodeExecutionData[]> {
  const p = paramsOf(ctx, i);

  if (resource === "asset") {
    if (operation === "upload") {
      const asset = await api.uploadBinary(ctx, i, p("binaryProperty", "data"), {
        collection: p("collection", ""),
        retentionDays: p("retentionDays", 0),
        wait: p("waitForReady", true)
      });
      return [{ json: assetRef(asset) }];
    }
    if (operation === "uploadFromUrl") {
      const urls = String(p("urls", ""))
        .split(/[\s,]+/)
        .map((u) => u.trim())
        .filter(Boolean);
      const results = await api.uploadFromUrls(ctx, urls, {
        collection: p("collection", ""),
        retentionDays: p("retentionDays", 0),
        wait: p("waitForReady", true),
        itemIndex: i
      });
      // One output item per URL, a failed one included: a workflow routes the misses instead of stopping on them. A URL
      // the service took whose ingest then FAILED is a miss too, and carries `error` the same way, beside its asset (#759).
      return results.map((r) => ({
        json: r.asset ? { url: r.url, ...assetRef(r.asset), error: r.error } : { url: r.url, error: r.error }
      }));
    }
    if (operation === "get") return [{ json: assetRef(await api.getAsset(ctx, p<string>("assetId"))) }];
    // A cursor (the nextCursor of an earlier List, #493) says where the page starts, so the Page field is not sent with it.
    const position = (): IDataObject => (p("cursor", "") ? { cursor: p("cursor", "") } : { page: p("page", 0) });
    if (operation === "list") {
      const { items, meta } = await api.listAssets(ctx, {
        collection: p("collection", ""),
        q: p("q", ""),
        mime: p("mime", ""),
        status: p("status", ""),
        createdFrom: p("createdFrom", ""),
        createdTo: p("createdTo", ""),
        ...position(),
        perPage: p("perPage", 100)
      });
      return items.map((a) => ({
        json: { ...assetRef(a), page: meta?.page, total: meta?.total, hasMore: meta?.hasMore, nextCursor: meta?.nextCursor ?? null }
      }));
    }
    if (operation === "listCollections") {
      const { items, meta } = await api.listCollections(ctx, { q: p("q", ""), ...position(), perPage: p("perPage", 100) });
      return items.map((c) => ({
        json: {
          collection: c.collection,
          count: c.count,
          lastAddedAt: c.lastCreatedAt ? new Date(c.lastCreatedAt).toISOString() : undefined,
          page: meta?.page,
          total: meta?.total,
          hasMore: meta?.hasMore,
          nextCursor: meta?.nextCursor ?? null
        }
      }));
    }
    if (operation === "publish") {
      const ids = assetIdsField(ctx, i, "publish");
      if (!ids.length)
        throw api.localCheck(new NodeOperationError(ctx.getNode(), "Asset IDs is empty", { itemIndex: i }), "asset-ids-empty");
      return (await api.publishAssets(ctx, ids, { itemIndex: i })).map((a) => ({ json: assetRef(a) }));
    }
  }

  if (resource === "op" && operation === "run") {
    const op = p<string>("op");
    const options = p<RunOptions>("options", {});
    const { assetIds, imageCount } = await resolveInputAssets(ctx, i, input, options, op);
    const body = buildOpJobBody({
      op,
      assetIds,
      imageCount,
      prompt: p("prompt", ""),
      count: op === "generate" ? p("count", 1) : undefined,
      model: options.model,
      parameters: parseParameters(p("parameters", "{}")),
      collection: options.collection,
      retentionDays: options.retentionDays
    });
    return runJob(ctx, i, body, lanes);
  }

  if (resource === "preset" && operation === "run") {
    const options = p<RunOptions>("options", {});
    const fromPrompt = input.mode === "none";
    // A prompt on a preset with no one AI step to put it on stops here (#1031), before any upload or job: the service
    // refuses it (imagestep#362), and that 400 is where an 11-24 new user's first run ended. The preset is read only when
    // Prompt is filled, at the version the run pins; a read that fails leaves the answer to the service, as before.
    const ref = pinVersion(p<string>("preset"), p("presetVersion", 0));
    if (String(p("prompt", "") ?? "").trim()) {
      const slot = presetPromptSlot(await lanes.presetSteps(ref));
      if (slot === "none" || slot === "several") {
        throw api.localCheck(
          new NodeOperationError(
            ctx.getNode(),
            slot === "none"
              ? `Preset '${ref}' has no AI step, so Prompt has nothing to replace`
              : `Preset '${ref}' runs several steps, so Prompt has no one step to replace`,
            {
              itemIndex: i,
              description:
                slot === "none"
                  ? "Clear Prompt to run the preset as it is saved, or pick a generate or edit preset — the Preset list marks the ones that take a prompt."
                  : "Clear Prompt to run the prompts saved on the preset's steps, or change the prompt on the step itself, in the console's preset editor."
            }
          ),
          "preset-prompt-unused"
        );
      }
    }
    const { assetIds, imageCount } = await resolveInputAssets(ctx, i, input, options);
    if (!assetIds.length && !imageCount && !fromPrompt)
      throw api.localCheck(
        new NodeOperationError(ctx.getNode(), "A preset needs at least one input asset", { itemIndex: i }),
        "preset-no-input"
      );
    return runJob(
      ctx,
      i,
      buildPresetJobBody({
        presetId: p<string>("preset"),
        assetIds,
        imageCount,
        version: p("presetVersion", 0),
        collection: options.collection,
        retentionDays: options.retentionDays,
        prompt: p("prompt", ""),
        count: p("count", 0),
        fromPrompt
      }),
      lanes
    );
  }

  if (resource === "job") {
    const id = p<string>("jobId");
    const job = operation === "wait" ? await api.waitJob(ctx, id, { timeoutMs: p("waitSeconds", 180) * 1000 }) : await api.getJob(ctx, id);
    return finish(ctx, job, { publish: p("publish", true), download: p("downloadOutput", false), itemIndex: i });
  }

  throw api.localCheck(new NodeOperationError(ctx.getNode(), `Unsupported: ${resource}.${operation}`, { itemIndex: i }), "unsupported");
}

/**
 * The images the current item runs on: `{ assetIds }` uploaded from the binary property, fetched from the
 * image URL (as Asset → Upload From URL fetches one), taken from the field, or none.
 *
 * A Dry Run over a Binary File or an Image URL stores nothing (#572): it answers `{ assetIds: [], imageCount: 1 }`, and the service
 * prices the one image by count (imagestep#586) — the price depends on the op, model and parameters, never on the
 * pixels. Pricing it used to mean uploading it, and Dry Run, which says nothing is created, left an asset behind that
 * counted against the quota. The binary still has to be there, as it would for the run.
 */
async function resolveInputAssets(
  ctx: IExecuteFunctions,
  i: number,
  input: ItemInput,
  { collection, retentionDays }: RunOptions = {},
  op?: string
): Promise<{ assetIds: string[]; imageCount?: number }> {
  if (input.mode === "assetIds") return { assetIds: assetIdsField(ctx, i, op ? "op" : "preset") };
  if (input.mode === "url") {
    if (ctx.getNodeParameter("dryRun", i, false)) return { assetIds: [], imageCount: 1 };
    const [{ asset, error }] = await api.uploadFromUrls(ctx, [input.url], { collection, retentionDays, wait: true, itemIndex: i });
    if (error || !asset) throw ingestError(ctx, i, error, "imageUrl", input.url);
    return { assetIds: [asset.id] };
  }
  if (input.mode === "binary") {
    const property = input.property;
    const from = op ? "op" : "preset";
    // generate left on Binary File after a node with no file runs as Input None would (#852).
    if (op && INPUT_OPTIONAL_OPS.includes(op)) {
      try {
        ctx.helpers.assertBinaryData(i, property);
      } catch {
        return { assetIds: [] };
      }
    }
    if (ctx.getNodeParameter("dryRun", i, false)) {
      api.requireBinary(ctx, i, property, from);
      return { assetIds: [], imageCount: 1 };
    }
    const asset = await api.uploadBinary(ctx, i, property, { collection, retentionDays, wait: true, from });
    // Taken, then ingest FAILED (#759): a job on it would be accepted and fail item by item, with another code and the
    // job's `retryable` in place of the asset's, which says whether uploading the file again can help (#734).
    if (asset.status === "FAILED") throw ingestError(ctx, i, asset.error, property, asset.name || asset.id);
    return { assetIds: [asset.id] };
  }
  return { assetIds: [] };
}

/** An image the service could not take — a FAILED upload, an address it could not fetch — as the item's error, with the API's code. */
function ingestError(
  ctx: IExecuteFunctions,
  i: number,
  error: { code?: string; message?: string; retryable?: boolean } | null | undefined,
  param: string,
  image: string
): Failure {
  const { code = "internal_error", message = "ingest failed", retryable = true } = error || {};
  return Object.assign(
    new NodeOperationError(ctx.getNode(), `ImageStep ${code} (param: ${param}): ${image}: ${message}`, {
      itemIndex: i,
      description: `retryable=${retryable}`
    }),
    { code, retryable, param }
  );
}

/**
 * The Asset IDs field, split into ids — every one of which must look like an asset id (`ast_…`), or nothing is sent
 * (#901). A Chat Trigger's whole output mapped into the field went out as twelve "ids" cut from its JSON, and the 404
 * that listed them did not say what had gone wrong: the field wants the id alone, and a prompt belongs to generate.
 */
function assetIdsField(ctx: IExecuteFunctions, i: number, use: "op" | "preset" | "publish"): string[] {
  const raw = ctx.getNodeParameter("assetIds", i, "");
  const ids = normaliseIds(raw);
  if (ids.every((id) => id.startsWith("ast_"))) return ids;
  const text = typeof raw === "string" ? raw : JSON.stringify(raw);
  const shown = text.length > 60 ? `${text.slice(0, 60)}…` : text;
  const ways = [
    "Did the previous node's whole output get mapped into it? Map only the asset ID — after an ImageStep upload, the expression {{ $json.assetId }}.",
    ...(use === "op" ? ["To draw an image from text, set Op to generate, Input to None, and put the text in Prompt."] : []),
    ...(use === "preset" ? ["A preset whose first step is generate starts from a prompt: set Input to None."] : [])
  ];
  throw api.localCheck(
    new NodeOperationError(ctx.getNode(), `Asset IDs takes ImageStep asset IDs (ast_…), but got: ${shown}`, {
      itemIndex: i,
      description: ways.join(" ")
    }),
    "asset-ids-malformed"
  );
}

/**
 * Submit (or price) a job, then wait / publish / download per the node's switches.
 *
 * Publish Outputs and Download Outputs show only while Store Result is on (description.ts), and n8n answers a hidden
 * field with the fallback read here — for Publish, on. So an AI op, or a preset, left at Store Result off published
 * every output to a public URL while the field said nothing is published (#564). Off, a job still runs and is waited
 * for, and its outputs come back as asset ids that nobody else can read.
 */
async function runJob(ctx: IExecuteFunctions, i: number, body: JobBody, lanes: Lanes): Promise<INodeExecutionData[]> {
  const dryRun = ctx.getNodeParameter("dryRun", i, false);
  if (dryRun) return [{ json: { dryRun: true, request: body, estimate: await api.submitJob(ctx, body, { dryRun: true, itemIndex: i }) } }];
  if (!ctx.getNodeParameter("wait", i, true)) return [{ json: jobRef(await api.submitJob(ctx, body, { itemIndex: i })) }];
  const timeoutMs = (ctx.getNodeParameter("waitSeconds", i, 180) as number) * 1000;
  const started = Date.now();
  const job = await api.submitJob(ctx, body, { waitMs: timeoutMs, itemIndex: i });
  const done = await api.waitJob(ctx, job.id, { timeoutMs: Math.max(0, timeoutMs - (Date.now() - started)), known: job });
  const store = ctx.getNodeParameter("storeResult", i, false);
  // Store Result off hands the images straight back, as the synchronous path does (imagestep#1122). A version 1 node keeps
  // what its workflow was built on: one item with asset IDs and no image.
  if (!store && ctx.getNode().typeVersion >= 1.1) return withImages(ctx, done, i, lanes);
  return finish(ctx, done, {
    publish: !!store && (ctx.getNodeParameter("publish", i, true) as boolean),
    download: !!store && (ctx.getNodeParameter("downloadOutput", i, false) as boolean),
    itemIndex: i
  });
}

/**
 * The synchronous path: one image in, one image out, nothing stored.
 *
 * Returns null when this item cannot go that way, so the caller falls through to the job path. Two
 * questions decide it, and neither is a list kept in this file:
 *   - **may this op run synchronously** — the API's answer (`GET /api/v1/ops` → `syncEndpoint`), so
 *     a deterministic op added to the API works here without a release; AI ops have no
 *     `syncEndpoint` and never will;
 *   - **is this item one image** — {@link syncInput}, which reads its Input.
 */
async function runSyncOp(
  ctx: IExecuteFunctions,
  i: number,
  op: string,
  from: ItemInput,
  lanes: Lanes
): Promise<INodeExecutionData[] | null> {
  const p = paramsOf(ctx, i);
  let endpoints: Record<string, string | null>;
  try {
    endpoints = await lanes.syncEndpoints();
  } catch {
    return null; // catalogue unreachable → the job path still works. Slower beats wrong.
  }
  // Only an op the catalogue answers at /images/transform, the one endpoint this path calls (#901).
  if (endpoints[op] !== "POST /api/v1/images/transform") return null;

  const input = await syncInput(ctx, i, from);
  if (!input) return null;

  const qs = { op, ...parseParameters(p("parameters", "{}")) };
  const answer = await api.apiRequestBinary(ctx, "/api/v1/images/transform", {
    qs,
    body: input.body,
    contentType: input.contentType
  });
  const out = answer.buffer as Buffer;
  const mimeType = answer.mimeType;

  const fileName = renameExtension(input.fileName, mimeType);
  return [
    {
      json: { op, mode: "sync", stored: false, bytes: out.length, mimeType, ...input.json },
      binary: { [input.property]: await ctx.helpers.prepareBinaryData(out, fileName, mimeType) }
    }
  ];
}

/**
 * What the synchronous call sends for this item — or null when the item is not one image, which
 * means the job path (#92). The sync face takes bytes OR a reference, so Input decides which:
 *
 *   - **Binary File** → the bytes of that property, raw body, back out on the same property.
 *   - **Image URL** → the JSON form `{"url"}` (contract §9): the service fetches it, and nothing is stored either.
 *   - **Asset IDs**, exactly one → the JSON form `{"assetId"}` (contract §9): the service reads its
 *     own bucket, runs the op and hands the bytes straight back. Still nothing stored, still no
 *     publish — an asset you already own does not have to become a job to be resized. Several ids
 *     are a batch and a batch is a job; none is nothing to do here.
 *   - **None** (generate) → no input bytes at all, so there is nothing this path could send.
 */
async function syncInput(
  ctx: IExecuteFunctions,
  i: number,
  input: ItemInput
): Promise<{ body: Buffer | string; contentType: string; fileName: string; property: string; json?: IDataObject } | null> {
  if (input.mode === "binary") {
    const property = input.property;
    const meta = api.requireBinary(ctx, i, property, "op");
    return {
      body: await ctx.helpers.getBinaryDataBuffer(i, property),
      contentType: meta.mimeType || "application/octet-stream",
      fileName: meta.fileName || "image",
      property
    };
  }
  if (input.mode === "url") {
    return {
      body: JSON.stringify({ url: input.url }),
      contentType: "application/json",
      fileName: input.url.replace(/[?#].*$/, "").match(/^https?:\/\/[^/]+\/(?:.*\/)?([^/]+)$/i)?.[1] ?? "image",
      property: "data",
      json: { sourceUrl: input.url }
    };
  }
  if (input.mode === "assetIds") {
    const ids = assetIdsField(ctx, i, "op");
    if (ids.length !== 1) return null;
    return {
      body: JSON.stringify({ assetId: ids[0] }),
      contentType: "application/json",
      fileName: ids[0],
      property: "data",
      json: { sourceAssetId: ids[0] }
    };
  }
  return null;
}

/** `photo.jpg` + `image/webp` → `photo.webp`, so a downstream Write File node does the right thing. */
function renameExtension(fileName: string, mimeType: string): string {
  const ext = (mimeType.split("/")[1] || "").replace("jpeg", "jpg");
  if (!ext) return fileName;
  const dot = fileName.lastIndexOf(".");
  return (dot > 0 ? fileName.slice(0, dot) : fileName) + "." + ext;
}

/** An asset's name as a file name: its extension replaced by the bytes' own, or added — a job's output often has none. */
function withExtension(name: string, mimeType: string): string {
  return renameExtension(/\.[a-z0-9]{2,4}$/i.test(name) ? name : `${name}.bin`, mimeType);
}

/** jobRef with outputs — one item, or one item per output carrying the bytes when downloading. */
async function finish(
  ctx: IExecuteFunctions,
  job: Job,
  { publish, download, itemIndex }: { publish: boolean; download: boolean; itemIndex: number }
): Promise<INodeExecutionData[]> {
  // analyze writes its answer onto the input assets and creates none (imagestep#202): nothing to publish or download.
  if (job.type === "parse") return [{ json: { ...jobRef(job), analyses: analysesOf(job) } }];
  const outputs = await api.collectOutputs(ctx, job, { publish, itemIndex });
  const ref = jobRef(job, outputs);
  if (!download || !outputs.length) return [{ json: ref }];
  const out: INodeExecutionData[] = [];
  for (const asset of outputs) {
    const { buffer, mimeType, fileName } = await api.downloadOutput(ctx, asset);
    out.push({
      json: { ...ref, output: assetRef(asset) },
      binary: { data: await ctx.helpers.prepareBinaryData(buffer, fileName, mimeType) }
    });
  }
  return out;
}

/**
 * A finished job with its images in the output, one item per output in `data`, and nothing published (imagestep#1122).
 * Fetched one after another, so that one image at a time is in this process's memory; n8n keeps each in its binary store.
 *
 * The job is paid for by now, so a fetch that fails never fails the item: that output keeps its asset ID, says why in
 * `downloadError`, and the output panel says it once. When a side gives no answer at all the outputs after it are not
 * tried, or a long batch would wait out the timeout once for each.
 */
async function withImages(ctx: IExecuteFunctions, job: Job, itemIndex: number, lanes: Lanes): Promise<INodeExecutionData[]> {
  const [plain] = await finish(ctx, job, { publish: false, download: false, itemIndex });
  const outputs = (plain.json.outputs ?? []) as IDataObject[];
  if (!outputs.length) return [plain];
  const out: INodeExecutionData[] = [];
  let unanswered = "";
  for (const output of outputs) {
    const json = { ...plain.json, output };
    let reason = unanswered;
    if (!reason) {
      try {
        const { buffer, mimeType, fileName } = await api.privateOutput(ctx, {
          id: String(output.assetId),
          name: output.name as string | undefined,
          mimeType: output.mimeType as string | undefined
        });
        out.push({ json, binary: { data: await ctx.helpers.prepareBinaryData(buffer, withExtension(fileName, mimeType), mimeType) } });
        continue;
      } catch (error) {
        reason = (error as Failure).message;
        if ((error as Failure).unanswered) unanswered = reason;
      }
    }
    lanes.imagesMissing = { count: (lanes.imagesMissing?.count ?? 0) + 1, reason: lanes.imagesMissing?.reason ?? reason };
    out.push({ json: { ...json, downloadError: reason } });
  }
  return out;
}

/** Each analyzed input's answer: its job item's output (imagestep#338), one per item, in item order. */
function analysesOf(job: Job): IDataObject[] {
  return (job.items || []).filter((i) => i.status === "COMPLETED" && i.output).map((i) => ({ assetId: i.sourceAssetId, output: i.output }));
}

/** The Options collection of Operation → Run and Preset → Run. */
interface RunOptions {
  model?: string;
  collection?: string;
  retentionDays?: number;
}

/** `p(name, fallback)`: the current item's parameter. */
function paramsOf(ctx: IExecuteFunctions, i: number): Param {
  return ((name: string, fallback?: unknown) => ctx.getNodeParameter(name, i, fallback as never)) as Param;
}
