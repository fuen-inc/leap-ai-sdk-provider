import {
  AISDKError,
  APICallError,
  type JSONObject,
  type JSONValue,
} from "@ai-sdk/provider";
import {
  convertBase64ToUint8Array,
  delay,
  type FetchFunction,
  withUserAgentSuffix,
} from "@ai-sdk/provider-utils";
import { z } from "zod/v4";

import { VERSION } from "./version";

/** What every Leap model is made with: where the API is, how to sign a call, and which fetch to use. */
export type LeapConfig = {
  provider: string;
  baseURL: string;
  headers: () => Record<string, string | undefined>;
  fetch?: FetchFunction;
  /** How long an image call waits for its run before it gives up, in milliseconds. */
  pollTimeoutMs: number;
  /** For tests: the clock a response is stamped with. */
  currentDate?: () => Date;
};

/** One input of a model's schema, as much of JSON Schema as the mapping reads. */
export type InputProperty = {
  type?: string | undefined;
  enum?: (string | number)[] | undefined;
  oneOf?: { const: string | number }[] | undefined;
  pattern?: string | undefined;
  minimum?: number | undefined;
  maximum?: number | undefined;
  minItems?: number | undefined;
  maxItems?: number | undefined;
  items?: InputProperty | undefined;
  "x-leap-ui"?: { widget?: string | undefined } | undefined;
};

const choice = z.union([z.string(), z.number()]);

const propertySchema: z.ZodType<InputProperty> = z.lazy(() =>
  z.object({
    type: z.string().optional(),
    enum: z.array(choice).optional(),
    oneOf: z.array(z.object({ const: choice })).optional(),
    pattern: z.string().optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    minItems: z.number().optional(),
    maxItems: z.number().optional(),
    items: propertySchema.optional(),
    "x-leap-ui": z.object({ widget: z.string().optional() }).optional(),
  }),
);

/** A model's input schema: the fields `GET /v1/models/{id}` lists. */
const inputSchemaSchema = z.object({
  properties: z.record(z.string(), propertySchema).optional(),
  required: z.array(z.string()).optional(),
});

export type InputSchema = z.infer<typeof inputSchemaSchema>;

/** A run, as `POST /v1/generations` and `GET /v1/generations/{id}` answer it. */
export const generationSchema = z.object({
  id: z.string(),
  status: z.enum(["queued", "running", "succeeded", "failed", "canceled"]),
  provider: z.string().nullish(),
  output: z
    .array(
      z.object({
        type: z.string(),
        url: z.string(),
        content_type: z.string(),
        width: z.number().nullish(),
        height: z.number().nullish(),
      }),
    )
    .default([]),
  error: z.object({ message: z.string() }).nullish(),
  failure_cause: z.string().nullish(),
  usage: z.object({ cost_usd: z.string().nullable() }).optional(),
});

export type Generation = z.infer<typeof generationSchema>;

const fileIdSchema = z.object({ id: z.string() });

const uploadSchema = z.object({
  id: z.string(),
  upload_url: z.string(),
  upload_method: z.string(),
  upload_headers: z.record(z.string(), z.string()),
});

/** Leap's error envelope, read for its code, message and help page. */
const errorSchema = z.object({
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
    doc_url: z.string().nullish(),
  }),
});

/** A file the run takes, as the AI SDK hands it over. */
export type InputFile =
  | { type: "file"; mediaType: string; data: string | Uint8Array }
  | { type: "url"; url: string; mediaType?: string };

const FINISHED = new Set(["succeeded", "failed", "canceled"]);

/** Whether a run has ended, one way or another. */
export const isFinished = (generation: Pick<Generation, "status">) =>
  FINISHED.has(generation.status);

/** Why a run ended without a result, in one sentence. */
export const failureOf = (generation: Generation) =>
  generation.status === "canceled"
    ? `Generation ${generation.id} was canceled.`
    : `Generation ${generation.id} failed${generation.failure_cause ? ` (${generation.failure_cause})` : ""}: ${(generation.error?.message ?? "no reason given").replace(/\.$/, "")}. It was not charged.`;

/** A run that ended without a result. Nothing was charged for it. */
export class LeapGenerationError extends AISDKError {
  readonly generationId: string;
  readonly status: Generation["status"];
  readonly failureCause: string | null;

  constructor(generation: Generation) {
    super({ name: "LeapGenerationError", message: failureOf(generation) });
    this.generationId = generation.id;
    this.status = generation.status;
    this.failureCause = generation.failure_cause ?? null;
  }
}

const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504]);

/** A body as JSON, or nothing when it isn't JSON. */
function json(text: string): JSONValue | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The metadata the SDK passes on for a run: its ID, cost and upstream. */
export const runMetadata = (generation: Generation): JSONObject => ({
  generationId: generation.id,
  costUsd: generation.usage?.cost_usd ?? null,
  upstream: generation.provider ?? null,
});

/** The calls a model makes to Leap's REST API. */
export class LeapClient {
  private readonly schemas = new Map<string, Promise<InputSchema>>();

  constructor(private readonly config: LeapConfig) {}

  private get fetch(): FetchFunction {
    return this.config.fetch ?? globalThis.fetch;
  }

  /** Calls the API and parses its answer, or throws its error as an APICallError. */
  async call<T>(
    path: string,
    schema: z.ZodType<T>,
    init: {
      method?: string;
      body?: JSONValue;
      raw?: { bytes: Uint8Array<ArrayBuffer>; type: string };
      headers?: Record<string, string | undefined>;
      abortSignal?: AbortSignal | undefined;
    } = {},
  ): Promise<{ value: T; headers: Record<string, string> }> {
    const url = `${this.config.baseURL}${path}`;

    // The AI SDK's own user agent comes in the call's headers; ours goes after it.
    const headers = withUserAgentSuffix(
      {
        ...this.config.headers(),
        ...(init.body !== undefined && { "content-type": "application/json" }),
        ...(init.raw && { "content-type": init.raw.type }),
        ...init.headers,
      },
      `ai-sdk-leap/${VERSION}`,
    );

    const response = await this.fetch(url, {
      method:
        init.method ?? (init.body !== undefined || init.raw ? "POST" : "GET"),
      headers,
      body: init.raw
        ? init.raw.bytes
        : init.body !== undefined
          ? JSON.stringify(init.body)
          : undefined,
      signal: init.abortSignal ?? null,
    });

    const text = await response.text();
    const responseHeaders = Object.fromEntries(response.headers.entries());

    if (!response.ok) {
      const error = errorSchema.safeParse(json(text)).data?.error;

      throw new APICallError({
        message: error
          ? `${error.code ?? response.status}: ${error.message ?? "the Leap API refused the call"}${error.doc_url ? ` (${error.doc_url})` : ""}`
          : `The Leap API answered ${response.status}.`,
        url,
        requestBodyValues: init.body,
        statusCode: response.status,
        responseHeaders,
        responseBody: text,
        isRetryable: RETRYABLE.has(response.status),
        data: error,
      });
    }

    return { value: schema.parse(json(text)), headers: responseHeaders };
  }

  /** The model's input schema, read once per model. */
  schema(model: string, abortSignal?: AbortSignal): Promise<InputSchema> {
    const id = model.split("@")[0] ?? model;
    let schema = this.schemas.get(id);

    if (!schema) {
      schema = this.call(
        `/v1/models/${id}`,
        z.object({ input_schema: inputSchemaSchema }),
        { abortSignal },
      ).then(({ value }) => value.input_schema);

      // A failed read is tried again on the next call.
      schema.catch(() => this.schemas.delete(id));
      this.schemas.set(id, schema);
    }

    return schema;
  }

  /** Starts a run. `wait` holds the answer up to that many seconds for the run to end. */
  create(
    body: { model: string; input: JSONObject; webhook?: string },
    options: {
      wait?: number;
      headers?: Record<string, string | undefined>;
      abortSignal?: AbortSignal | undefined;
    },
  ) {
    return this.call("/v1/generations", generationSchema, {
      body,
      headers: {
        ...(options.wait && { prefer: `wait=${options.wait}` }),
        ...options.headers,
      },
      abortSignal: options.abortSignal,
    });
  }

  /** Reads a run again; `wait` holds the answer until it ends or that many seconds pass. */
  get(
    id: string,
    options: { wait?: number; abortSignal?: AbortSignal | undefined } = {},
  ) {
    return this.call(`/v1/generations/${id}`, generationSchema, {
      headers: options.wait ? { prefer: `wait=${options.wait}` } : {},
      abortSignal: options.abortSignal,
    });
  }

  /** Reads a run until it ends, holding each read open for up to a minute. */
  async settle(
    generation: Generation,
    headers: Record<string, string>,
    abortSignal?: AbortSignal,
  ): Promise<{ generation: Generation; headers: Record<string, string> }> {
    const deadline = Date.now() + this.config.pollTimeoutMs;
    let current = { generation, headers };

    while (!isFinished(current.generation)) {
      if (Date.now() >= deadline) {
        throw new AISDKError({
          name: "LeapTimeoutError",
          message: `Generation ${generation.id} was still ${current.generation.status} after ${Math.round(this.config.pollTimeoutMs / 1000)} s. Read it later with GET /v1/generations/${generation.id}; it is charged only if it succeeds.`,
        });
      }

      const read = await this.get(generation.id, { wait: 60, abortSignal });

      // A read that came back at once is not waiting: give the run a moment.
      if (!isFinished(read.value)) await delay(1000, { abortSignal });

      current = { generation: read.value, headers: read.headers };
    }

    if (current.generation.status !== "succeeded") {
      throw new LeapGenerationError(current.generation);
    }

    return current;
  }

  /**
   * Stores a file the run takes and returns its ID. Inputs take file IDs,
   * not links, so a link is downloaded first. An image goes up in one
   * request; a video or a sound in three (start, PUT, complete).
   */
  async upload(file: InputFile, abortSignal?: AbortSignal): Promise<string> {
    const { bytes, type } = await this.bytesOf(file, abortSignal);

    if (type.startsWith("image/")) {
      const { value } = await this.call("/v1/files", fileIdSchema, {
        raw: { bytes, type },
        abortSignal,
      });

      return value.id;
    }

    const { value: upload } = await this.call("/v1/uploads", uploadSchema, {
      body: { content_type: type, bytes: bytes.length },
      abortSignal,
    });

    const put = await this.fetch(upload.upload_url, {
      method: upload.upload_method,
      headers: upload.upload_headers,
      body: bytes,
      signal: abortSignal ?? null,
    });

    if (!put.ok) {
      throw new APICallError({
        message: `The upload of a ${type} file answered ${put.status}.`,
        url: upload.upload_url,
        requestBodyValues: { content_type: type, bytes: bytes.length },
        statusCode: put.status,
        isRetryable: RETRYABLE.has(put.status),
      });
    }

    const { value } = await this.call(
      `/v1/uploads/${upload.id}/complete`,
      fileIdSchema,
      { body: {}, abortSignal },
    );

    return value.id;
  }

  /** Downloads a run's output. Its link is signed and lasts a day. */
  async download(url: string, abortSignal?: AbortSignal): Promise<Uint8Array> {
    const response = await this.fetch(url, { signal: abortSignal ?? null });

    if (!response.ok) {
      throw new APICallError({
        message: `Downloading an output answered ${response.status}.`,
        url,
        requestBodyValues: undefined,
        statusCode: response.status,
        isRetryable: RETRYABLE.has(response.status),
      });
    }

    return new Uint8Array(await response.arrayBuffer());
  }

  private async bytesOf(
    file: InputFile,
    abortSignal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string }> {
    if (file.type === "file") {
      return {
        // A copy, so fetch gets bytes on an ArrayBuffer of their own.
        bytes:
          file.data instanceof Uint8Array
            ? new Uint8Array(file.data)
            : convertBase64ToUint8Array(file.data),
        type: file.mediaType,
      };
    }

    const response = await this.fetch(file.url, {
      signal: abortSignal ?? null,
    });

    if (!response.ok) {
      throw new APICallError({
        message: `Fetching the input file answered ${response.status}.`,
        url: file.url,
        requestBodyValues: undefined,
        statusCode: response.status,
        isRetryable: RETRYABLE.has(response.status),
      });
    }

    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      type:
        file.mediaType ??
        response.headers.get("content-type")?.split(";")[0]?.trim() ??
        "application/octet-stream",
    };
  }
}
