import "@testing-library/jest-dom/vitest";

// Neither DOM implementation lays out text: give ranges empty geometry, as hidden text has.
if (typeof Range !== "undefined") {
  Range.prototype.getClientRects ??= () => document.createElement("div").getClientRects();
  Range.prototype.getBoundingClientRect ??= () => document.createElement("div").getBoundingClientRect();
}

if (typeof Element !== "undefined") Element.prototype.scrollIntoView ??= () => {};
