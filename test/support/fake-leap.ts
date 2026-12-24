// A stand-in for Leap's REST API: the routes the provider calls, answering
// the way the API does, and a record of what each request sent.

import type { InputSchema } from "../../src/leap-client";

type Schema = InputSchema;

export type Seen = {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
};

/** How one run plays out: the statuses its reads answer, in turn. */
export type Script = {
  statuses: string[];
  output?: { type: string; content_type: string }[];
  failure?: { message: string; cause: string };
};

export function fakeLeap({
  schemas,
  runs,
  refuse,
}: {
  schemas: Record<string, Schema>;
  runs: Script[];
  /** An error the next POST /v1/generations answers instead. */
  refuse?: { status: number; code: string; message: string };
}) {
  const seen: Seen[] = [];
  const reads = new Map<string, number>();
  const scripts = new Map<string, Script>();
  let made = 0;

  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const raw = new Uint8Array(await request.arrayBuffer());
      const type = request.headers.get("content-type") ?? "";

      seen.push({
        method: request.method,
        path: url.pathname,
        headers: Object.fromEntries(request.headers.entries()),
        body:
          type.includes("json") && raw.length > 0
            ? JSON.parse(new TextDecoder().decode(raw))
            : raw.length,
      });

      const route = `${request.method} ${url.pathname}`;

      if (url.pathname.startsWith("/out/")) {
        return new Response(new Uint8Array([1, 2, 3, url.pathname.length]), {
          headers: { "content-type": "image/png" },
        });
      }

      if (route === "PUT /put/upl_1")
        return new Response(null, { status: 200 });

      if (request.headers.get("authorization") !== "Bearer leap_test") {
        return error(401, "invalid_api_key", "That API key isn't valid.");
      }

      const model = /^\/v1\/models\/(.+)$/.exec(url.pathname)?.[1];

      if (request.method === "GET" && model) {
        const schema = schemas[model];

        return schema
          ? Response.json({
              id: model,
              input_schema: { type: "object", ...schema },
            })
          : error(404, "resource_not_found", "No such model.");
      }

      if (route === "POST /v1/files") {
        return Response.json({
          id: `file_image${String(seen.length).padStart(19, "0")}`,
        });
      }

      if (route === "POST /v1/uploads") {
        return Response.json({
          id: "file_media0000000000000000000",
          upload_url: `${url.origin}/put/upl_1`,
          upload_method: "PUT",
          upload_headers: { "x-content-type": "video/mp4" },
        });
      }

      if (route === "POST /v1/uploads/file_media0000000000000000000/complete") {
        return Response.json({ id: "file_media0000000000000000000" });
      }

      if (route === "POST /v1/generations") {
        if (refuse) return error(refuse.status, refuse.code, refuse.message);

        const script = runs[made];
        const id = `gen_${made++}`;

        if (!script) return error(500, "internal_error", "No run scripted.");

        scripts.set(id, script);
        reads.set(id, 0);

        return Response.json(
          generation(id, url.origin, script, script.statuses[0] ?? "queued"),
          {
            status: 201,
          },
        );
      }

      const read = /^\/v1\/generations\/(gen_\d+)$/.exec(url.pathname)?.[1];

      if (request.method === "GET" && read && scripts.has(read)) {
        const script = scripts.get(read)!;

        const index = Math.min(
          (reads.get(read) ?? 0) + 1,
          script.statuses.length - 1,
        );

        reads.set(read, index);

        return Response.json(
          generation(
            read,
            url.origin,
            script,
            script.statuses[index] ?? "queued",
          ),
        );
      }

      return error(404, "not_found", `No route ${route}.`);
    },
  });

  return {
    url: server.url.origin,
    seen,
    stop: () => server.stop(true),
  };
}

function generation(
  id: string,
  origin: string,
  script: Script,
  status: string,
) {
  const done = status === "succeeded";

  return {
    id,
    object: "generation",
    model: "creator/model",
    status,
    provider: done ? "fal" : null,
    output: done
      ? (script.output ?? [{ type: "image", content_type: "image/png" }]).map(
          (output, index) => ({
            ...output,
            url: `${origin}/out/${id}-${index}`,
            width: 1024,
            height: 1024,
          }),
        )
      : [],
    error:
      status === "failed"
        ? { message: script.failure?.message ?? "It failed." }
        : null,
    failure_cause:
      status === "failed" ? (script.failure?.cause ?? "provider_error") : null,
    usage: { cost_usd: done ? "0.054000" : null },
  };
}

function error(status: number, code: string, message: string) {
  return Response.json(
    {
      error: {
        type: "invalid_request_error",
        code,
        message,
        param: null,
        doc_url: `https://www.tryleap.ai/docs/errors#${code}`,
        request_id: "req_test",
      },
    },
    { status },
  );
}
