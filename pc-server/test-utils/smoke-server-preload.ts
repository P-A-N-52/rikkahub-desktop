// Only the source smoke server loads this; both startup and forced catalog refresh stay local.
const nativeFetch = globalThis.fetch;
const modelCatalog = "https://models.dev/api.json";
const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);

globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.href === modelCatalog) return Response.json({});
  if ((url.protocol === "http:" || url.protocol === "https:") && !loopbackHosts.has(url.hostname)) {
    throw new Error(`Unexpected non-loopback smoke request: ${url.origin}`);
  }
  return nativeFetch(input, init);
}, nativeFetch);

export {};
