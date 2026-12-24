# Leap provider for the AI SDK

`@leap-ai/ai-sdk-provider` runs Leap's image and video models from the [Vercel AI SDK](https://ai-sdk.dev): `generateImage` for pictures and `experimental_generateVideo` for clips. One Leap key reaches Nano Banana, GPT Image, FLUX, Seedream, Veo, Kling, Seedance and the rest of the [catalog](https://www.tryleap.ai/models?utm_source=npm&utm_medium=integration&utm_campaign=ai-sdk), and every run is paid from one balance in dollars. A run that fails costs nothing.

## Install

```sh
npm install @leap-ai/ai-sdk-provider ai
```

Create a key at [app.tryleap.ai/go/api](https://app.tryleap.ai/go/api?utm_source=npm&utm_medium=integration&utm_campaign=ai-sdk) and put it in `LEAP_API_KEY`. Keys run on paid credit: pick a plan on the same page before the first call (they start at $5 a month).

## Images

```ts
import { leap } from "@leap-ai/ai-sdk-provider";
import { generateImage } from "ai";

const { image, providerMetadata } = await generateImage({
  model: leap.image("google/nano-banana"),
  prompt: "A ceramic teapot on a linen tablecloth, morning light",
  aspectRatio: "4:5",
});

// image.uint8Array holds the picture; providerMetadata.leap.images[0].costUsd what it cost.
```

To edit, pass pictures with the prompt. The provider uploads them and puts their IDs where the model takes images:

```ts
const { image } = await generateImage({
  model: leap.image("openai/gpt-image-2.5-sunburst"),
  prompt: { text: "Put the lamp on a marble side table", images: [lampPhoto] },
});
```

## Video

```ts
import { experimental_generateVideo as generateVideo } from "ai";

const { video } = await generateVideo({
  model: leap.video("bytedance/seedance-2.0"),
  prompt: "A heron lands on a still lake at dawn",
  duration: 5,
  resolution: "1280x720",
  generateAudio: true,
});
```

A clip takes a minute or more. The SDK starts the run and reads it every 5 seconds until it ends, for up to 10 minutes; `poll: { intervalMs, timeoutMs }` changes both. A first and last frame go in `frameImages`, and references in `inputReferences`.

## Settings the AI SDK has no name for

Each model has its own [input schema](https://www.tryleap.ai/docs/models). The provider reads it once and sends only what the model takes: an option a model doesn't have comes back as a warning instead of an error. Anything else goes under `providerOptions.leap.input`:

```ts
await generateImage({
  model: leap.image("google/nano-banana-pro"),
  prompt: "A poster for a Saturday market",
  providerOptions: {
    leap: {
      input: { settings: { resolution: "4K" } },
      // Leap posts a signed event here when the run ends.
      webhook: "https://example.com/leap-events",
    },
  },
});
```

`providerOptions.leap.idempotencyKey` makes a retry return the same run instead of starting a second one; without it, each call gets a key of its own.

## Settings

```ts
import { createLeap } from "@leap-ai/ai-sdk-provider";

const leap = createLeap({
  apiKey: process.env.MY_LEAP_KEY, // defaults to LEAP_API_KEY
  imageTimeoutMs: 300_000, // how long an image call waits, 10 minutes by default
});
```

A run that fails throws `LeapGenerationError` with its reason (`failureCause` is `provider_refused` when the model's safety filter said no). An error from the API, such as `402 top_up_required`, throws the AI SDK's `APICallError` with Leap's error code and a link to what to do.

Docs: [tryleap.ai/docs](https://www.tryleap.ai/docs?utm_source=npm&utm_medium=integration&utm_campaign=ai-sdk). MIT licensed.
