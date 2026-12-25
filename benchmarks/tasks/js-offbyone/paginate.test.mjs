import { test } from "node:test";
import assert from "node:assert/strict";
import { paginate } from "./paginate.mjs";

const items = [1, 2, 3, 4, 5];
test("first page", () => assert.deepEqual(paginate(items, 1, 2), [1, 2]));
test("last page", () => assert.deepEqual(paginate(items, 3, 2), [5]));
