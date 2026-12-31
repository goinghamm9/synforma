/** The bridge Netlify's runtime puts on the global object; its presence is also what the Blobs client looks for. */
const runtime = globalThis as typeof globalThis & { netlifyBlobsContext?: unknown; Netlify?: unknown };

/** True where Netlify provides its Blobs context to the running function. */
export function netlifyBlobsAvailable(): boolean {
  return Boolean(runtime.netlifyBlobsContext || process.env.NETLIFY_BLOBS_CONTEXT);
}

/** True when this process runs on Netlify, as far as the runtime shows it. Nothing a request carries can influence this. */
export function onNetlify(): boolean {
  return netlifyBlobsAvailable() || Boolean(runtime.Netlify) || process.env.NETLIFY === "true";
}
