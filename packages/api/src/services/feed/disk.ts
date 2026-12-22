/**
 * An optional copy of the held feeds on disk (STCP_DATA_DIR), so a restart still has them when the operator has
 * since replaced its file or its site is down. Nothing here is ever fatal: a directory that is missing, read-only,
 * full or damaged only means there is no copy, and a log line.
 *
 * The files are the operator's data, for which no licence is stated: keep the directory out of images and git.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logFeedError } from "../../lib/log.js";
import type { FeedSource } from "./types.js";
import { MAX_ZIP_BYTES } from "./zip.js";

/** One feed held: where it came from, and what is needed to ask for it again conditionally. */
export interface SavedFeed {
  digest: string;
  source: FeedSource;
  /** The source was serving it when it was saved. */
  current: boolean;
  url: string | null;
  etag: string | null;
  lastModified: string | null;
}

const MANIFEST = "feeds.json";
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_SAVED = 12;
/** Only files with these names are ever deleted. */
const OURS = /^(?:feed-[0-9a-f]{64}\.zip|[0-9a-f-]{36}\.tmp)$/;

const zipName = (digest: string) => `feed-${digest}.zip`;
export const digestOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const text = (v: unknown): v is string | null => v === null || (typeof v === "string" && v.length <= 2000);

function isSaved(v: unknown): v is SavedFeed {
  const s = v as Partial<SavedFeed> | null;
  return (
    !!s &&
    typeof s.digest === "string" &&
    /^[0-9a-f]{64}$/.test(s.digest) &&
    (s.source === "operator" || s.source === "extra" || s.source === "portal") &&
    typeof s.current === "boolean" &&
    text(s.url) &&
    text(s.etag) &&
    text(s.lastModified)
  );
}

export class FeedDisk {
  constructor(private readonly dir: string) {}

  /** The saved list; empty if there is none or it cannot be read. */
  list(): SavedFeed[] {
    try {
      const path = join(this.dir, MANIFEST);
      if (statSync(path).size > MAX_MANIFEST_BYTES) throw new RangeError("manifest too large");
      const json = JSON.parse(readFileSync(path, "utf8")) as { feeds?: unknown };
      return Array.isArray(json.feeds) ? json.feeds.filter(isSaved).slice(0, MAX_SAVED) : [];
    } catch (e) {
      if ((e as { code?: string }).code !== "ENOENT") logFeedError("disk", e);
      return [];
    }
  }

  /** A saved zip, only if it is exactly the bytes that were saved. A damaged one is removed, to be written again. */
  read(digest: string): Uint8Array | null {
    const path = join(this.dir, zipName(digest));
    try {
      if (statSync(path).size <= MAX_ZIP_BYTES) {
        const bytes = readFileSync(path);
        if (digestOf(bytes) === digest) return bytes;
      }
      logFeedError("disk", new RangeError("damaged file"));
      rmSync(path, { force: true });
    } catch (e) {
      logFeedError("disk", e);
    }
    return null;
  }

  put(digest: string, bytes: Uint8Array): void {
    try {
      if (this.size(digest) !== bytes.length) this.write(zipName(digest), bytes);
    } catch (e) {
      logFeedError("disk", e);
    }
  }

  /**
   * Records what is held and removes the zips no longer listed. If any of it did not reach the disk (it is full,
   * say), the previous list and files are left as they are: an older good copy beats none.
   * Returns the digests that are not on disk.
   */
  keep(feeds: SavedFeed[]): string[] {
    const missing = feeds.filter((f) => this.size(f.digest) === null).map((f) => f.digest);
    if (missing.length) return missing;
    try {
      this.write(MANIFEST, Buffer.from(JSON.stringify({ feeds }, null, 1)));
      const wanted = new Set(feeds.map((f) => zipName(f.digest)));
      for (const name of readdirSync(this.dir)) if (OURS.test(name) && !wanted.has(name)) rmSync(join(this.dir, name), { force: true });
    } catch (e) {
      logFeedError("disk", e);
    }
    return [];
  }

  private size(digest: string): number | null {
    try {
      const s = statSync(join(this.dir, zipName(digest)));
      return s.isFile() ? s.size : null;
    } catch {
      return null;
    }
  }

  /** Atomic: a reader sees the old file or the new one, never half of one. */
  private write(name: string, bytes: Uint8Array): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = join(this.dir, `${randomUUID()}.tmp`);
    try {
      writeFileSync(tmp, bytes, { flag: "wx" });
      const fd = openSync(tmp, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, join(this.dir, name));
    } finally {
      rmSync(tmp, { force: true });
    }
  }
}
