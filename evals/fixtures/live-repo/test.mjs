import assert from "node:assert/strict";
import { add } from "./src/calculator.mjs";

assert.equal(add(2, 3), 5);
console.log("calculator tests passed");
