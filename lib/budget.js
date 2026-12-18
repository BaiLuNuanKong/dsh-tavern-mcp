export const BUDGET = 32 * 1024;

export function clipText(text, from, maxChars, byteBudget = BUDGET - 2048) {
  const totalChars = text.length;
  let to = Math.min(totalChars, from + maxChars);
  let slice = text.slice(from, to);
  while (Buffer.byteLength(slice, "utf8") > byteBudget && to > from) {
    to = Math.max(from, to - Math.ceil((to - from) / 4));
    slice = text.slice(from, to);
  }
  return { text: slice, from, to, totalChars, done: to >= totalChars };
}

export function toolResult(obj) {
  return { content: [{ type: "text", text: JSON.stringify(obj) }] };
}

export function toolError(err) {
  return {
    content: [{ type: "text", text: JSON.stringify({ ok: false, error: err.message, errorCode: err.errorCode ?? "ERROR" }) }],
    isError: true,
  };
}
