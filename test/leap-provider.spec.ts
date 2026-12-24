import { afterEach, describe, expect, test } from "bun:test";
import { APICallError } from "@ai-sdk/provider";
import { experimental_generateVideo, generateImage } from "ai";
import { z } from "zod/v4";

import { createLeap } from "../src";
import { fakeLeap } from "./support/fake-leap";

const FILE = { type: "string", pattern: "^file_[0-9A-Za-z]{24}$" };

// Nano Banana's inputs, and Seedance 2.0's, as the catalog publishes them.
const SCHEMAS = {
  "google/nano-banana": {
    required: ["prompt"],
    properties: {
      prompt: { type: "string" },
      images: {
        type: "array",
        maxItems: 3,
        items: FILE,
        "x-leap-ui": { widget: "image" },
      },
      aspect_ratio: { type: "string", enum: ["1:1", "16:9"] },
      n: { type: "integer", minimum: 1, maximum: 4 },
    },
  },
  "bytedance/seedance-2.0": {
    required: ["prompt"],
    properties: {
      prompt: { type: "string" },
      aspect_ratio: { type: "string", enum: ["16:9", "9:16"] },
      first_frame: { ...FILE, "x-leap-ui": { widget: "image" } },
      last_frame: { ...FILE, "x-leap-ui": { widget: "image" } },
      duration: { type: "integer", enum: [5, 10] },
      resolution: { type: "string", enum: ["480p", "720p", "1080p"] },
      audio: { type: "boolean" },
    },
  },
};

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

let api: ReturnType<typeof fakeLeap> | undefined;

afterEach(async () => {
  await api?.stop();
  api = undefined;
});

const leapAt = (url: string) =>
  createLeap({ apiKey: "leap_test", baseURL: url });

describe("generateImage on Leap", () => {
  test("sends only what the model takes, uploads the photo, waits out a slow run and returns the bytes", async () => {
    api = fakeLeap({
      schemas: SCHEMAS,
      runs: [{ statuses: ["running", "running", "succeeded"] }],
    });

    const result = await generateImage({
      model: leapAt(api.url).image("google/nano-banana"),
      prompt: { text: "The same lamp on a marble table", images: [PNG] },
      aspectRatio: "16:9",
      seed: 7,
      size: "1024x1024",
    });

    const run = api.seen.find((request) => request.path === "/v1/generations");

    expect(run?.body).toEqual({
      model: "google/nano-banana",
      input: {
        prompt: "The same lamp on a marble table",
        aspect_ratio: "16:9",
        images: [expect.stringMatching(/^file_image/)],
      },
    });
    expect(run?.headers["prefer"]).toBe("wait=60");
    expect(run?.headers["idempotency-key"]).toBeString();
    expect(run?.headers["user-agent"]).toContain("ai-sdk-leap/");

    // The run outlasted the first wait, so it was read until it ended.
    expect(
      api.seen.filter((request) => request.path === "/v1/generations/gen_0"),
    ).toHaveLength(2);
    expect(result.image.uint8Array).toEqual(new Uint8Array([1, 2, 3, 12]));
    expect(result.providerMetadata["leap"]?.["images"]).toEqual([
      expect.objectContaining({ generationId: "gen_0", costUsd: "0.054000" }),
    ]);
    expect(
      result.warnings.map((warning) => "feature" in warning && warning.feature),
    ).toEqual(["seed", "size"]);
  });

  test("asks for several images in one run when the model's n takes them", async () => {
    api = fakeLeap({
      schemas: SCHEMAS,
      runs: [
        {
          statuses: ["succeeded"],
          output: [
            { type: "image", content_type: "image/png" },
            { type: "image", content_type: "image/png" },
          ],
        },
      ],
    });

    const result = await generateImage({
      model: leapAt(api.url).image("google/nano-banana"),
      prompt: "Four takes on a fox logo",
      n: 2,
    });

    const runs = api.seen.filter(
      (request) => request.path === "/v1/generations",
    );

    expect(runs.map((request) => request.body)).toEqual([
      {
        model: "google/nano-banana",
        input: { prompt: "Four takes on a fox logo", n: 2 },
      },
    ]);
    expect(result.images).toHaveLength(2);
  });

  test("throws a failed run's reason and says it was not charged", async () => {
    api = fakeLeap({
      schemas: SCHEMAS,
      runs: [
        {
          statuses: ["failed"],
          failure: {
            message: "The model refused the prompt.",
            cause: "provider_refused",
          },
        },
      ],
    });

    const run = generateImage({
      model: leapAt(api.url).image("google/nano-banana"),
      prompt: "Something it refuses",
      maxRetries: 0,
    });

    await expect(run).rejects.toThrow(
      "Generation gen_0 failed (provider_refused): The model refused the prompt. It was not charged.",
    );
  });

  test("passes an API refusal on with its code and page, and does not retry it", async () => {
    api = fakeLeap({
      schemas: SCHEMAS,
      runs: [],
      refuse: {
        status: 402,
        code: "top_up_required",
        message: "Pick a plan to use API keys.",
      },
    });

    const run = generateImage({
      model: leapAt(api.url).image("google/nano-banana"),
      prompt: "A fox",
    });

    // A refusal that isn't retryable reaches the caller as it is.
    await expect(run).rejects.toBeInstanceOf(APICallError);
    await expect(run).rejects.toMatchObject({
      message:
        "top_up_required: Pick a plan to use API keys. (https://www.tryleap.ai/docs/errors#top_up_required)",
      isRetryable: false,
      statusCode: 402,
    });
    expect(
      api.seen.filter((request) => request.path === "/v1/generations"),
    ).toHaveLength(1);
  });
});

describe("experimental_generateVideo on Leap", () => {
  test("puts each frame where the model takes it, fits the length and resolution, and reads the run until it ends", async () => {
    api = fakeLeap({
      schemas: SCHEMAS,
      runs: [
        {
          statuses: ["queued", "running", "succeeded"],
          output: [{ type: "video", content_type: "video/mp4" }],
        },
      ],
    });

    const result = await experimental_generateVideo({
      model: leapAt(api.url).video("bytedance/seedance-2.0"),
      prompt: "The lamp turns on at dusk",
      frameImages: [
        { image: PNG, frameType: "first_frame" },
        { image: PNG, frameType: "last_frame" },
      ],
      duration: 5,
      resolution: "1920x1080",
      aspectRatio: "16:9",
      generateAudio: true,
      fps: 30,
      poll: { intervalMs: 1 },
      // The SDK downloads from public hosts only; the fake one is local.
      download: async () => ({
        data: new Uint8Array([0, 0, 0, 24]),
        mediaType: "video/mp4",
      }),
    });

    const run = api.seen.find((request) => request.path === "/v1/generations");

    expect(run?.body).toEqual({
      model: "bytedance/seedance-2.0",
      input: {
        prompt: "The lamp turns on at dusk",
        aspect_ratio: "16:9",
        duration: 5,
        audio: true,
        resolution: "1080p",
        first_frame: expect.stringMatching(/^file_image/),
        last_frame: expect.stringMatching(/^file_image/),
      },
    });

    const { input } = z
      .object({ input: z.record(z.string(), z.json()) })
      .parse(run?.body);

    // Each frame went up once, and each kept its own place.
    expect(input["first_frame"]).not.toBe(input["last_frame"]);
    expect(
      api.seen.filter((request) => request.path === "/v1/files"),
    ).toHaveLength(2);
    expect(run?.headers["prefer"]).toBeUndefined();
    expect(result.videos).toHaveLength(1);
    expect(result.providerMetadata["leap"]).toMatchObject({
      generationId: "gen_0",
    });
    expect(
      result.warnings.map((warning) => "feature" in warning && warning.feature),
    ).toEqual(["fps"]);
  });

  test("ends with the run's reason when it fails", async () => {
    api = fakeLeap({
      schemas: SCHEMAS,
      runs: [
        {
          statuses: ["running", "failed"],
          failure: { message: "Timed out upstream.", cause: "timeout" },
        },
      ],
    });

    const run = experimental_generateVideo({
      model: leapAt(api.url).video("bytedance/seedance-2.0"),
      prompt: "A heron lands",
      poll: { intervalMs: 1 },
      maxRetries: 0,
    });

    await expect(run).rejects.toThrow(
      "Generation gen_0 failed (timeout): Timed out upstream. It was not charged.",
    );
  });
});
