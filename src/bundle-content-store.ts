import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join, relative } from "node:path";
import type { BundleInitialization } from "./bundle-initialization";

/** Bundle-relative directory whose file names are the SHA-256 of their own bytes. */
export const BUNDLE_CONTENT_DIR = "content";

/** True only for a regular file (never a followed link) holding exactly these bytes. */
export function holdsBundleContent(path: string, bytes: Uint8Array): boolean {
  try {
    const entry = lstatSync(path);
    return entry.isFile() && entry.size === bytes.byteLength && readFileSync(path).equals(bytes);
  } catch {
    return false; // Absent or unreadable content is stored again; that write reports real I/O errors.
  }
}

/**
 * Write-once content shared by every invocation and exchange of one bundle.
 * Content lives and dies with its bundle: nothing is shared between bundles.
 *
 * `dir` receives new content. `publishedDir` is the bundle a private staging
 * directory will be published into (the same directory for ordinary writes);
 * content it already holds is referenced instead of being staged again.
 */
export class BundleContentStore {
  private readonly stored = new Map<string, Promise<void>>();

  constructor(
    private readonly dir: string,
    private readonly publishedDir: string,
    private readonly work: BundleInitialization,
  ) {}

  /**
   * Store the exact bytes and return their path relative to `fromDir`, a
   * directory below `dir`. The reference is valid once `written` resolves (and,
   * for a staged bundle, once it is published); await it before finishing.
   */
  put(content: string | Uint8Array, fromDir: string): { path: string; written: Promise<void> } {
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const name = createHash("sha256").update(bytes).digest("hex");
    let written = this.stored.get(name);
    if (!written) {
      written = this.work.run(() => this.write(name, bytes));
      this.stored.set(name, written);
    }
    return { path: relative(fromDir, join(this.dir, BUNDLE_CONTENT_DIR, name)), written };
  }

  private async write(name: string, bytes: Uint8Array): Promise<void> {
    if (holdsBundleContent(join(this.publishedDir, BUNDLE_CONTENT_DIR, name), bytes)) return;
    const contentDir = join(this.dir, BUNDLE_CONTENT_DIR);
    const target = join(contentDir, name);
    // An interrupted write must never leave partial bytes under a content name.
    const temporary = join(contentDir, `${name}.${randomUUID()}.tmp`);
    await this.work.mkdir(contentDir, { recursive: true });
    try {
      await this.work.writeFile(temporary, bytes, { flag: "wx" });
      await rename(temporary, target);
    } catch (error) {
      await this.work.rm(temporary, { force: true }).catch(() => undefined);
      // Windows can refuse to replace a file that a concurrent writer just stored.
      if (!holdsBundleContent(target, bytes)) throw error;
    }
  }
}
