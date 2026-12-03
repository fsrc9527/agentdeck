import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const limit = 4 * 1024 * 1024;
const device = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const within = (root: string, path: string) => {
  const partial = relative(root, path);
  return partial !== ".." && !partial.startsWith(".." + sep) && !isAbsolute(partial);
};
async function statIfExists(path: string) {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export class WorkspaceFiles {
  private pending = Promise.resolve();
  constructor(private readonly root: string) {}

  private queue(run: () => Promise<string>) {
    const result = this.pending.then(run);
    this.pending = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private async file(input: string, createParents: boolean) {
    const path = resolve(this.root, input),
      partial = relative(this.root, path);
    if (
      !partial ||
      !within(this.root, path) ||
      partial.split(sep).some((part) => part.includes(":") || /[ .]$/.test(part) || device.test(part))
    ) {
      throw new Error("The file must be inside the approved workspace.");
    }
    let directory = this.root;
    for (const part of partial.split(sep).slice(0, -1)) {
      directory = join(directory, part);
      const stat = await statIfExists(directory);
      if (!stat && createParents)
        await fs.mkdir(directory).catch((error) => {
          if (error.code !== "EEXIST") throw error;
        });
      const actual = await fs.lstat(directory);
      if (
        actual.isSymbolicLink() ||
        !actual.isDirectory() ||
        !within(this.root, await fs.realpath(directory))
      ) {
        throw new Error("The file parent must be a directory inside the approved workspace.");
      }
    }
    const existing = await statIfExists(path);
    if (
      existing &&
      (!existing.isFile() || existing.isSymbolicLink() || !within(this.root, await fs.realpath(path)))
    ) {
      throw new Error("Choose a regular file inside the approved workspace.");
    }
    return { path, existing, partial };
  }

  private async commit(path: string, content: string, mode?: number) {
    if (Buffer.byteLength(content) > limit) throw new Error("Text files are limited to 4 MiB.");
    const folder = dirname(path),
      temporary = join(folder, ".agentdeck-" + randomUUID() + ".tmp");
    await fs.writeFile(temporary, content, { flag: "wx", mode: mode === undefined ? 0o666 : mode & 0o777 });
    try {
      if (!within(this.root, await fs.realpath(folder)))
        throw new Error("The file parent moved outside the approved workspace.");
      await fs.rename(temporary, path);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
  write(input: string, content: string) {
    return this.queue(async () => {
      const { path, existing, partial } = await this.file(input, true);
      await this.commit(path, content, existing?.mode);
      return partial;
    });
  }
  edit(input: string, oldText: string, newText: string) {
    return this.queue(async () => {
      const { path, existing, partial } = await this.file(input, false);
      if (!existing || existing.size > limit)
        throw new Error("Choose an existing UTF-8 text file under 4 MiB.");
      const bytes = await fs.readFile(path),
        text = bytes.toString("utf8");
      if (!Buffer.from(text).equals(bytes)) throw new Error("Choose a UTF-8 text file.");
      const start = text.indexOf(oldText);
      if (!oldText || start < 0 || text.indexOf(oldText, start + 1) >= 0)
        throw new Error("The original text must occur exactly once.");
      await this.commit(
        path,
        text.slice(0, start) + newText + text.slice(start + oldText.length),
        existing.mode,
      );
      return partial;
    });
  }
}
