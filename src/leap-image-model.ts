import type {
  ImageModelV4,
  ImageModelV4CallOptions,
  ImageModelV4Result,
} from "@ai-sdk/provider";

import { type Draft, offer, placeFiles } from "./input";
import { type LeapClient, type LeapConfig, runMetadata } from "./leap-client";
import { leapOptionsOf, startHeaders } from "./options";

/** Image models people reach for first; any image model ID in Leap's catalog works. */
export type LeapImageModelId =
  | "google/nano-banana"
  | "google/nano-banana-2"
  | "google/nano-banana-pro"
  | "openai/gpt-image-2"
  | "openai/gpt-image-2.5-sunburst"
  | "black-forest-labs/flux-3-image"
  | "black-forest-labs/flux-2-pro"
  | "black-forest-labs/flux-schnell"
  | "bytedance/seedream-5.0-pro"
  | "ideogram/ideogram-4.5"
  | "recraft/recraft-v4.1"
  | "xai/grok-imagine-image"
  | (string & {});

/**
 * One of Leap's image models (or an image preset, `leap/name@N`) as an AI
 * SDK image model. Each call starts a run, waits for it, and downloads
 * what it made; a run that fails costs nothing and throws.
 */
export class LeapImageModel implements ImageModelV4 {
  readonly specificationVersion = "v4";

  constructor(
    readonly modelId: LeapImageModelId,
    private readonly config: LeapConfig,
    private readonly client: LeapClient,
  ) {}

  get provider(): string {
    return this.config.provider;
  }

  /** As many as the model's `n` takes in one run, else one a run. */
  readonly maxImagesPerCall = async (): Promise<number> => {
    const n = (await this.client.schema(this.modelId)).properties?.["n"];

    return n?.maximum ?? 1;
  };

  readonly supportsFileInputs = true;

  async doGenerate(
    options: ImageModelV4CallOptions,
  ): Promise<ImageModelV4Result> {
    const now = this.config.currentDate?.() ?? new Date();
    const leap = await leapOptionsOf(options.providerOptions);
    const schema = await this.client.schema(this.modelId, options.abortSignal);
    const draft: Draft = { input: {}, warnings: [] };

    offer(draft, schema, "prompt", options.prompt, "prompt");
    offer(draft, schema, "aspect_ratio", options.aspectRatio, "aspectRatio");
    offer(draft, schema, "seed", options.seed, "seed");

    if (options.n > 1) offer(draft, schema, "n", options.n, "n");

    if (options.size) {
      draft.warnings.push({
        type: "unsupported",
        feature: "size",
        details:
          "Leap's models take an aspect ratio and, on some, a resolution: use aspectRatio, or providerOptions.leap.input.",
      });
    }

    const files = await Promise.all(
      (options.files ?? []).map((file) =>
        this.client.upload(file, options.abortSignal),
      ),
    );

    placeFiles(draft, schema, "image", files, "files");

    if (options.mask) {
      const mask = await this.client.upload(options.mask, options.abortSignal);

      offer(draft, schema, "mask_image", mask, "mask");
    }

    const started = await this.client.create(
      {
        model: this.modelId,
        input: { ...draft.input, ...leap?.input },
        ...(leap?.webhook && { webhook: leap.webhook }),
      },
      {
        wait: 60,
        headers: startHeaders(options.headers, leap),
        abortSignal: options.abortSignal,
      },
    );

    const { generation, headers } = await this.client.settle(
      started.value,
      started.headers,
      options.abortSignal,
    );

    const outputs = generation.output.filter(
      (output) => output.type === "image",
    );

    const images = await Promise.all(
      outputs.map((output) =>
        this.client.download(output.url, options.abortSignal),
      ),
    );

    return {
      images,
      warnings: draft.warnings,
      // The SDK keeps one entry per image, so each names the run that made it.
      providerMetadata: {
        leap: {
          images: outputs.map((output) => ({
            url: output.url,
            contentType: output.content_type,
            width: output.width ?? null,
            height: output.height ?? null,
            ...runMetadata(generation),
          })),
        },
      },
      response: { timestamp: now, modelId: this.modelId, headers },
    };
  }
}
