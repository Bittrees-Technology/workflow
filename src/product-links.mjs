export const products = Object.freeze([
  { id: "roles", label: "Roles", url: "https://roles.bittrees.org", authority: "Access authority" },
  { id: "workflows", label: "Workflows", url: "https://workflow.bittrees.org", authority: "Work execution" },
  { id: "crm", label: "CRM", url: "https://crm.bittrees.org", authority: "Records" },
  { id: "ai", label: "Bittrees AI", url: "https://ai.bittrees.org", authority: "Local companion" },
].map(Object.freeze));

// Match the complete string so credentials, redirects and extra URL parts fail closed.
export function isProductUrl(url) {
  return products.some(product => product.url === url);
}

export function productLinks(currentId) {
  if (!products.some(product => product.id === currentId)) {
    throw new RangeError("Unknown Bittrees product");
  }
  return products.map(product => ({ ...product, current: product.id === currentId }));
}
