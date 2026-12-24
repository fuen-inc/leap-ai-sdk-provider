import {
  type Experimental_VideoModelV4,
  type ImageModelV4,
  NoSuchModelError,
  type ProviderV4,
} from "@ai-sdk/provider";
import {
  type FetchFunction,
  loadApiKey,
  withoutTrailingSlash,
} from "@ai-sdk/provider-utils";

import { LeapClient, type LeapConfig } from "./leap-client";
import { LeapImageModel, type LeapImageModelId } from "./leap-image-model";
import { LeapVideoModel, type LeapVideoModelId } from "./leap-video-model";

export type LeapProviderSettings = {
  /** A Leap API key, `leap_...`. Defaults to the `LEAP_API_KEY` environment variable. */
  apiKey?: string;
  /** Where the API is. Defaults to `https://api.tryleap.ai`. */
  baseURL?: string;
  /** Headers to send with every request. */
  headers?: Record<string, string>;
  /** A fetch to use instead of the global one, for a proxy or a test. */
  fetch?: FetchFunction;
  /**
   * How long an image call waits for its run, in milliseconds (10 minutes
   * by default). Video calls take the AI SDK's `poll.timeoutMs` instead.
   */
  imageTimeoutMs?: number;
};

export interface LeapProvider extends ProviderV4 {
  /** An image model or image preset, for `generateImage`. */
  image(modelId: LeapImageModelId): ImageModelV4;
  imageModel(modelId: LeapImageModelId): ImageModelV4;
  /** A video model or video preset, for `experimental_generateVideo`. */
  video(modelId: LeapVideoModelId): Experimental_VideoModelV4;
  videoModel(modelId: LeapVideoModelId): Experimental_VideoModelV4;
}

/** Makes a Leap provider: one key and one balance for every image and video model Leap runs. */
export function createLeap(settings: LeapProviderSettings = {}): LeapProvider {
  const config: LeapConfig = {
    provider: "leap",
    baseURL: withoutTrailingSlash(settings.baseURL) ?? "https://api.tryleap.ai",
    headers: () => ({
      authorization: `Bearer ${loadApiKey({
        apiKey: settings.apiKey,
        environmentVariableName: "LEAP_API_KEY",
        description: "Leap",
      })}`,
      ...settings.headers,
    }),
    ...(settings.fetch && { fetch: settings.fetch }),
    pollTimeoutMs: settings.imageTimeoutMs ?? 600_000,
  };

  // One client per provider, so each model's schema is read once.
  const client = new LeapClient(config);

  const image = (modelId: LeapImageModelId) =>
    new LeapImageModel(modelId, config, client);

  const video = (modelId: LeapVideoModelId) =>
    new LeapVideoModel(modelId, config, client);

  return {
    specificationVersion: "v4",
    image,
    imageModel: image,
    video,
    videoModel: video,
    languageModel: (modelId: string) => {
      throw new NoSuchModelError({ modelId, modelType: "languageModel" });
    },
    embeddingModel: (modelId: string) => {
      throw new NoSuchModelError({ modelId, modelType: "embeddingModel" });
    },
  };
}

/** A Leap provider that reads its key from `LEAP_API_KEY`. */
export const leap = createLeap();
