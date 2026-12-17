import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { completeAnswerFiles } from "../src/rpc-answer-files.ts";

it("returns a bounded list of relative matches and rejects paths outside the Pi workspace", async () => {
  const parent = await mkdtemp(join(tmpdir(), "answer-files-"));
  const cwd = join(parent, "workspace");
  try {
    await mkdir(join(cwd, "docs"), { recursive: true });
    await writeFile(join(cwd, "docs", "Main.md"), "");
    await writeFile(join(cwd, "docs", ".private"), "");
    await writeFile(join(parent, "outside.txt"), "");
    await symlink(parent, join(cwd, "escape"), "dir");
    await symlink(join(cwd, "docs"), join(cwd, "inside"), "dir");
    await Promise.all(Array.from({ length: 41 }, (_, i) => writeFile(join(cwd, `match-${i}.txt`), "")));

    expect(await completeAnswerFiles(cwd, "do")).toEqual(["docs/"]);
    expect(await completeAnswerFiles(cwd, "docs/")).toEqual(["docs/Main.md"]);
    expect(await completeAnswerFiles(cwd, "docs/.p")).toEqual(["docs/.private"]);
    expect(await completeAnswerFiles(cwd, "inside/m")).toEqual(["inside/Main.md"]);
    expect(await completeAnswerFiles(cwd, "match-")).toHaveLength(40);
    for (const prefix of ["../out", parent + "/", "escape/", "docs/../../", "esc", "x".repeat(1025), null]) {
      expect(await completeAnswerFiles(cwd, prefix)).toEqual([]);
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
