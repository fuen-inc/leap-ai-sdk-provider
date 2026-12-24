import type {
  Experimental_VideoModelV4 as VideoModelV4,
  Experimental_VideoModelV4CallOptions as VideoModelV4CallOptions,
  Experimental_VideoModelV4OperationStartResult as VideoModelV4OperationStartResult,
  Experimental_VideoModelV4OperationStatusResult as VideoModelV4OperationStatusResult,
} from "@ai-sdk/provider";
import { z } from "zod/v4";

import {
  type Draft,
  offer,
  placeFiles,
  placeFrame,
  resolutionChoice,
} from "./input";
import {
  failureOf,
  type Generation,
  isFinished,
  type LeapClient,
  type LeapConfig,
  runMetadata,
} from "./leap-client";
import { leapOptionsOf, startHeaders } from "./options";

/** Video models people reach for first; any video model ID in Leap's catalog works. */
export type LeapVideoModelId =
  | "google/veo-3.1"
  | "google/veo-3.1-fast"
  | "kling/kling-3.0"
  | "bytedance/seedance-2.0"
  | "bytedance/seedance-2.5"
  | "xai/grok-imagine-video"
  | "alibaba/wan-3.0"
  | "minimax/hailuo-2.3"
  | "pixverse/pixverse-v6"
  | (string & {});

/** What `doStart` hands the SDK to read the run by. */
const operationSchema = z.object({ generationId: z.string() });

/** Where a first frame goes, by the names Leap's video models use. */
const FIRST_FRAME = ["first_frame", "image", "start_image"];

const LAST_FRAME = ["last_frame", "end_image"];

/**
 * One of Leap's video models as an AI SDK video model. A clip takes a
 * minute or more, so the model starts a run and the SDK reads it until it
 * ends (`experimental_generateVideo` polls every 5 s by default), or waits
 * for Leap's signed webhook when the call names one.
 */
export class LeapVideoModel implements VideoModelV4 {
  readonly specificationVersion = "v4";
  readonly maxVideosPerCall = 1;

  constructor(
    readonly modelId: LeapVideoModelId,
    private readonly config: LeapConfig,
    private readonly client: LeapClient,
  ) {}

  get provider(): string {
    return this.config.provider;
  }

  /** Leap posts `generation.succeeded` (or failed) to the run's webhook URL when it ends. */
  async handleWebhookOption(
    options: Parameters<NonNullable<VideoModelV4["handleWebhookOption"]>>[0],
  ) {
    const { url, received } = await options.webhook();

    return { webhookUrl: url, received };
  }

  async doStart(
    options: VideoModelV4CallOptions & { webhookUrl?: string },
  ): Promise<VideoModelV4OperationStartResult> {
    const now = this.config.currentDate?.() ?? new Date();
    const leap = await leapOptionsOf(options.providerOptions);
    const schema = await this.client.schema(this.modelId, options.abortSignal);
    const draft: Draft = { input: {}, warnings: [] };

    const upload = (file: Parameters<LeapClient["upload"]>[0]) =>
      this.client.upload(file, options.abortSignal);

    offer(draft, schema, "prompt", options.prompt, "prompt");

    if (options.aspectRatio !== "adaptive") {
      offer(draft, schema, "aspect_ratio", options.aspectRatio, "aspectRatio");
    }

    offer(draft, schema, "duration", options.duration, "duration");
    offer(draft, schema, "seed", options.seed, "seed");
    offer(draft, schema, "fps", options.fps, "fps");

    if (options.generateAudio !== undefined) {
      offer(
        draft,
        schema,
        schema.properties?.["generate_audio"] ? "generate_audio" : "audio",
        options.generateAudio,
        "generateAudio",
      );
    }

    if (options.resolution) {
      const choice = resolutionChoice(schema, options.resolution);

      if (choice) draft.input["resolution"] = choice;
      else
        draft.warnings.push({
          type: "unsupported",
          feature: "resolution",
          details: `This model has no resolution for ${options.resolution}.`,
        });
    }

    if (options.n > 1) offer(draft, schema, "n", options.n, "n");

    // The SDK hands a first frame over twice, as `image` and in
    // `frameImages`; it goes up once.
    const frames = [
      ...(options.image &&
      !options.frameImages?.some((frame) => frame.frameType === "first_frame")
        ? [{ image: options.image, frameType: "first_frame" as const }]
        : []),
      ...(options.frameImages ?? []),
    ];

    for (const frame of frames) {
      const id = await upload(frame.image);
      const names = frame.frameType === "last_frame" ? LAST_FRAME : FIRST_FRAME;

      if (!placeFrame(draft, schema, names, id)) {
        if (frame.frameType === "first_frame") {
          placeFiles(draft, schema, "image", [id], "image");
        } else {
          draft.warnings.push({
            type: "unsupported",
            feature: "frameImages",
            details: "This model takes no last frame.",
          });
        }
      }
    }

    // References go where the model takes each kind: images, videos, sounds.
    const references = await Promise.all(
      (options.inputReferences ?? []).map(async (file) => ({
        kind: kindOf(file.mediaType),
        id: await upload(file),
      })),
    );

    for (const kind of ["image", "video", "audio"] as const) {
      placeFiles(
        draft,
        schema,
        kind,
        references
          .filter((reference) => reference.kind === kind)
          .map((reference) => reference.id),
        "inputReferences",
      );
    }

    const webhook = options.webhookUrl ?? leap?.webhook;

    const { value, headers } = await this.client.create(
      {
        model: this.modelId,
        input: { ...draft.input, ...leap?.input },
        ...(webhook && { webhook }),
      },
      {
        headers: startHeaders(options.headers, leap),
        abortSignal: options.abortSignal,
      },
    );

    return {
      operation: { generationId: value.id },
      warnings: draft.warnings,
      providerMetadata: { leap: { generationId: value.id } },
      response: { timestamp: now, modelId: this.modelId, headers },
    };
  }

  async doStatus(options: {
    operation: unknown;
    abortSignal?: AbortSignal;
    headers?: Record<string, string | undefined>;
  }): Promise<VideoModelV4OperationStatusResult> {
    const now = this.config.currentDate?.() ?? new Date();
    const { generationId } = operationSchema.parse(options.operation);

    const { value: generation, headers } = await this.client.get(generationId, {
      abortSignal: options.abortSignal,
    });

    const response = { timestamp: now, modelId: this.modelId, headers };

    if (!isFinished(generation)) return { status: "pending", response };

    if (generation.status !== "succeeded") {
      return { status: "error", error: failureOf(generation), response };
    }

    const outputs = generation.output.filter(
      (output) => output.type === "video",
    );

    return {
      status: "completed",
      videos: outputs.map((output) => ({
        type: "url" as const,
        url: output.url,
        mediaType: output.content_type,
      })),
      warnings: [],
      providerMetadata: { leap: metadataOf(generation) },
      response,
    };
  }
}

function kindOf(mediaType: string | undefined): "image" | "video" | "audio" {
  if (mediaType?.startsWith("video/")) return "video";

  if (mediaType?.startsWith("audio/")) return "audio";

  return "image";
}

function metadataOf(generation: Generation) {
  return {
    ...runMetadata(generation),
    videos: generation.output
      .filter((output) => output.type === "video")
      .map((output) => ({
        url: output.url,
        contentType: output.content_type,
        width: output.width ?? null,
        height: output.height ?? null,
      })),
  };
}
