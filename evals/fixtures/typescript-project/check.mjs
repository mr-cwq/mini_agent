import { readFileSync } from "node:fs";

const source = readFileSync(
  new URL("./src/greeting.ts", import.meta.url),
  "utf8",
);
const expected = 'export const greeting = "hello, eval";\n';

if (source !== expected) {
  console.error("unexpected greeting source");
  process.exit(1);
}

console.log("greeting verified");
