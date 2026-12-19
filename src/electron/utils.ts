export const DEFAULT_TORRENTS_DIR = "web-archive-torrents";

export function parseRangeRaw(range: string, size: number) {
  let status = 200;
  if (!range) {
    return { status, contentLength: "" + size };
  }

  const m = range.match(/bytes=(-?[\d]+)(?:-([\d]+))?/);
  if (!m) {
    return { status, contentLength: "" + size };
  }

  let start = Number(m[1]);
  if (start < 0) {
    start = size + start;
  }
  const end = m[2] ? Number(m[2]) : size - 1;
  status = 206;
  const contentRange = `bytes ${start}-${end}/${size}`;
  const contentLength = `${end - start + 1}`;
  return { status, start, end, contentRange, contentLength };
}

export function parseRange(
  reqHeaders: Headers,
  headers: Headers,
  size: number,
) {
  const { status, start, end, contentLength, contentRange } = parseRangeRaw(
    reqHeaders.get("range") || "",
    size,
  );
  headers.set("content-length", contentLength);
  if (contentRange !== undefined) {
    headers.set("content-range", contentRange);
  }
  return { status, start, end };
}

export function notFound(url: string) {
  console.log("not found: " + url);
  const headers = { "Content-Type": 'text/html; charset="utf-8"' };
  return new Response(
    `Sorry, the url <b>${url}</b> could not be found in this archive.`,
    { status: 404, headers },
  );
}
