// An answer read no further than a size limit, so a very large or endless one cannot fill the memory.

/**
 * The body of `res` as text, or null once more than `limit` bytes of it have arrived. The rest is then let go.
 * The size an answer states is not enough to go by: a chunked one states none, and a packed one states its
 * packed size. The bytes counted here are the unpacked ones.
 */
export async function textUpTo(res, limit) {
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    // Leaving the loop cancels what is left of the answer.
    if (size > limit) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}
