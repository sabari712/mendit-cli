import { test } from "node:test";
import assert from "node:assert/strict";
import { capitalize, slugify } from "./strings.mjs";

test("capitalize", () => assert.equal(capitalize("abc"), "Abc"));
test("slugify basic", () => assert.equal(slugify("Hello World"), "hello-world"));
test("slugify punctuation", () => assert.equal(slugify("  Hello, World!  "), "hello-world"));
test("slugify collapses dashes", () => assert.equal(slugify("a -- b"), "a-b"));
