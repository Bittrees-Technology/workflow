import test from "node:test";
import assert from "node:assert/strict";
import { isProductUrl, productLinks, products } from "../src/product-links.mjs";

test("the switcher exposes exactly the four public product roots in order", () => {
  assert.deepEqual(products, [
    { id: "roles", label: "Roles", url: "https://roles.bittrees.org", authority: "Access authority" },
    { id: "workflows", label: "Workflows", url: "https://workflow.bittrees.org", authority: "Work execution" },
    { id: "crm", label: "CRM", url: "https://crm.bittrees.org", authority: "Records" },
    { id: "ai", label: "Bittrees AI", url: "https://ai.bittrees.org", authority: "Local companion" },
  ]);
  for (const { url } of products) assert.equal(isProductUrl(url), true);
});

test("each app marks only itself current without changing the catalog", () => {
  for (const { id } of products) {
    const links = productLinks(id);
    assert.deepEqual(links.filter(link => link.current).map(link => link.id), [id]);
    assert.deepEqual(links.map(({ current, ...product }) => product), products);
  }
  assert.throws(() => productLinks("unknown"), RangeError);
});

test("only exact catalog URLs are accepted", () => {
  for (const url of [
    undefined, null, "", "javascript:alert(1)", "data:text/html,test",
    "//crm.bittrees.org", "http://roles.bittrees.org", "https://workflows.bittrees.org",
    "https://roles.bittrees.org.example.com", "https://roles.bittrees.org@evil.example",
    "https://user@crm.bittrees.org", "https://ai.bittrees.org:8443",
    "https://ai.bittrees.org/device", "https://crm.bittrees.org?token=test",
    "https://workflow.bittrees.org#redirect", " https://roles.bittrees.org",
  ]) {
    assert.equal(isProductUrl(url), false, String(url));
  }
});
