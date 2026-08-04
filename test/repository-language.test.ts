import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const HAN_CHARACTER = /\p{Script=Han}/u;

function markdownFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) return markdownFiles(target);
    return entry.isFile() && entry.name.endsWith(".md") ? [target] : [];
  });
}

test("public repository documentation uses English", () => {
  const root = process.cwd();
  const files = [path.join(root, "README.md"), ...markdownFiles(path.join(root, "docs"))];
  const violations = files.flatMap((file) => {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    return lines.flatMap((line, index) => HAN_CHARACTER.test(line)
      ? [`${path.relative(root, file)}:${index + 1}`]
      : []);
  });
  assert.deepEqual(violations, [], `Non-English documentation found at: ${violations.join(", ")}`);
});
