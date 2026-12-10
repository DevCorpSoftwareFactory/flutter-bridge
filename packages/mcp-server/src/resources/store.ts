import fs from "node:fs";
import path from "node:path";

export interface SavedResource {
  name: string;
  path: string;
  bytes: number;
}

/**
 * Stores large artifacts (timelines, heap snapshots, screenshots) on disk
 * instead of keeping them in memory or in the agent's context.
 */
export class ResourceStore {
  constructor(private readonly dir: string) {}

  private ensureDir(): void {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  save(name: string, data: string | Uint8Array): SavedResource {
    this.ensureDir();
    const safe = name.replace(/[^A-Za-z0-9._-]+/g, "_");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(this.dir, `${stamp}-${safe}`);
    fs.writeFileSync(file, data);
    return { name: safe, path: file, bytes: typeof data === "string" ? Buffer.byteLength(data) : data.byteLength };
  }

  list(): SavedResource[] {
    if (!fs.existsSync(this.dir)) return [];
    return fs
      .readdirSync(this.dir)
      .sort()
      .map((name) => {
        const file = path.join(this.dir, name);
        const stat = fs.statSync(file);
        return { name, path: file, bytes: stat.size };
      });
  }

  read(name: string, maxBytes = 2_000_000): { path: string; text: string; truncated: boolean } {
    const file = path.join(this.dir, path.basename(name));
    const stat = fs.statSync(file);
    const handle = fs.openSync(file, "r");
    try {
      const size = Math.min(stat.size, maxBytes);
      const buf = Buffer.alloc(size);
      fs.readSync(handle, buf, 0, size, 0);
      return { path: file, text: buf.toString("utf8"), truncated: stat.size > maxBytes };
    } finally {
      fs.closeSync(handle);
    }
  }

  dirPath(): string {
    return this.dir;
  }
}
