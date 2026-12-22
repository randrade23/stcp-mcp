import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";

afterEach(() => vi.unstubAllGlobals());

describe("health endpoints", () => {
  for (const path of ["/health", "/healthz"]) {
    for (const apiToken of [undefined, "s3cret"]) {
      it(`${path} returns ok without any upstream call (${apiToken ? "token set" : "no token"})`, async () => {
        const upstream = vi.fn(async () => {
          throw new Error("upstream must not be called");
        });
        vi.stubGlobal("fetch", upstream);
        const res = await createApp({ apiToken }).request(path);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
        expect(upstream).not.toHaveBeenCalled();
      });
    }
  }
});
