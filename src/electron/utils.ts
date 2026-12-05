export function parseRange(
  reqHeaders: Headers,
  headers: Headers,
  size: number,
) {
  let status = 200;
  const range = reqHeaders.get("range");

  if (!range) {
    headers.set("content-length", "" + size);
    return { status };
  }

  const m = range.match(/bytes=(-?[\d]+)(?:-([\d]+))?/);
  if (!m) {
    return { status };
  }

  let start = Number(m[1]);
  if (start < 0) {
    start = size + start;
  }
  const end = m[2] ? Number(m[2]) : size - 1;
  status = 206;
  headers.set("content-range", `bytes ${start}-${end}/${size}`);
  headers.set("content-length", `${end - start + 1}`);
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
