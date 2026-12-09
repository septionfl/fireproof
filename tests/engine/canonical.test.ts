import { runInNewContext } from "node:vm";

import { expect, test } from "vitest";

import { canonicalJson, hashJson, sha256Hex } from "../../src/engine/canonical";

// The plan writes these five tests as arrow shorthands. strictTypeChecked
// rejects a shorthand that returns a void expression, so each body has braces. Names and values
// are the plan's.
test("sorts object keys recursively, keeps array order", () => {
  expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
});

test("omits undefined properties", () => {
  expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
});

test("rejects non-finite numbers", () => {
  expect(() => canonicalJson({ a: NaN })).toThrow(TypeError);
});

test("sha256 of empty string", () => {
  expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});

test("hashJson ignores key order and whitespace", () => {
  expect(hashJson(JSON.parse('{ "b":2,\n "a":1 }'))).toBe(hashJson({ a: 1, b: 2 }));
});

// The plan's first test cannot tell a sorted array from an unsorted one: its two elements are
// already in sorted order.
test("keeps array elements in the order given", () => {
  expect(canonicalJson(["b", "a", ["d", "c"]])).toBe('["b","a",["d","c"]]');
});

test("writes null, booleans, strings and numbers the way JSON.stringify does", () => {
  expect(canonicalJson([null, true, false, "x", 0, -0, -1.5, 1e21])).toBe('[null,true,false,"x",0,0,-1.5,1e+21]');
});

test("keeps null and omits undefined at every depth", () => {
  expect(canonicalJson({ a: null, b: [{ c: undefined, d: null }] })).toBe('{"a":null,"b":[{"d":null}]}');
});

// A locale-aware order would differ between runtimes, and so would every hash built on it.
test("orders keys by UTF-16 code unit, not by locale or numeric value", () => {
  expect(canonicalJson({ b: 1, B: 2, a: 3, "10": 4, "9": 5 })).toBe('{"10":4,"9":5,"B":2,"a":3,"b":1}');
});

// Unescaped, the first object would get the text of { a: 1, b: 2 }, and with it the same hash.
test("escapes keys and strings the way JSON does", () => {
  expect(canonicalJson({ 'a":1,"b': 2 })).toBe(String.raw`{"a\":1,\"b":2}`);
  expect(canonicalJson(["c\\d\n"])).toBe(String.raw`["c\\d\n"]`);
});

test.each([
  { name: "Infinity", value: Infinity },
  { name: "-Infinity", value: -Infinity },
])("rejects $name", ({ value }) => {
  expect(() => canonicalJson([value])).toThrow(TypeError);
});

// JSON text can hold a number that overflows to Infinity, so this TypeError is reachable from an
// imported bundle and not only from a mistake in our own code.
test("rejects a number that overflowed to Infinity while JSON text was parsed", () => {
  expect(() => canonicalJson(JSON.parse('{"a":1e999}'))).toThrow(TypeError);
});

// JSON.stringify would drop these as properties and write null for them in arrays. The plan
//  asks for a TypeError.
test.each([
  { name: "a function", value: () => 1 },
  { name: "a symbol", value: Symbol("s") },
  { name: "a bigint", value: 1n },
])("rejects $name wherever it sits", ({ value }) => {
  expect(() => canonicalJson(value)).toThrow(TypeError);
  expect(() => canonicalJson({ a: value })).toThrow(TypeError);
  expect(() => canonicalJson([value])).toThrow(TypeError);
});

test("rejects undefined at the top level", () => {
  expect(() => canonicalJson(undefined)).toThrow(TypeError);
});

// JSON.stringify writes null here, which would give [undefined] and [null] one hash.
test("rejects undefined inside an array, whether written or left as a hole", () => {
  const withHole: unknown[] = [];
  withHole[1] = "x";
  expect(() => canonicalJson([undefined])).toThrow(TypeError);
  expect(() => canonicalJson(withHole)).toThrow(TypeError);
});

class Point {
  x = 1;
}

// Object.keys shows nothing of a Date, Map or Set, so each would be written as {} and all of them
// would share one hash.
test.each([
  { name: "a Date", value: new Date(0) },
  { name: "a Map", value: new Map([["a", 1]]) },
  { name: "a Set", value: new Set([1]) },
  { name: "a class instance", value: new Point() },
])("rejects $name", ({ value }) => {
  expect(() => canonicalJson(value)).toThrow(TypeError);
});

test("accepts a plain object from another realm or without a prototype", () => {
  const fromAnotherRealm: unknown = runInNewContext("({ b: 1, a: 2 })");
  const withoutPrototype: unknown = Object.create(null, {
    b: { value: 1, enumerable: true },
    a: { value: 2, enumerable: true },
  });
  expect(canonicalJson(fromAnotherRealm)).toBe('{"a":2,"b":1}');
  expect(canonicalJson(withoutPrototype)).toBe('{"a":2,"b":1}');
});

// U+00E9 is C3 A9 in UTF-8. Hashed as Latin-1 (E9) the digest would start with de2e331d.
test("sha256Hex hashes the UTF-8 bytes of the text", () => {
  expect(sha256Hex("é")).toBe("4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c");
});

// The digest is that of the 13 bytes {"a":1,"b":2}, taken with sha256sum.
test("hashJson is the SHA-256 of the canonical text", () => {
  expect(hashJson({ b: 2, a: 1 })).toBe("43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777");
});
