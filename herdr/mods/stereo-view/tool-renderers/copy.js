const MAX_COPY = 128 * 1024 * 1024;

export async function collectToolCopy(readChunk) {
  const chunks = [];
  let size = 0;
  let total;
  do {
    const result = await readChunk(size);
    if (!Number.isSafeInteger(result?.total) || result.total < 0 || result.total > MAX_COPY ||
        (total !== undefined && result.total !== total) || typeof result.text !== "string" ||
        (!result.text.length && result.total !== 0) || size + result.text.length > result.total) {
      throw new Error(result?.error ?? "Could not copy this call.");
    }
    total = result.total;
    chunks.push(result.text);
    size += result.text.length;
  } while (size < total);
  return chunks.join("");
}
