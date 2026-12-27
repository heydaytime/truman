const origin = "http://127.0.0.1:8790";

// The playground can proxy same-origin requests to a live Worker.
export async function openLocalPlayground(page) {
  const settings = await page.request.get(origin + "/settings", { maxRedirects: 0 });
  if (settings.status() !== 200 || (await settings.json()).cloud !== false)
    throw Error("Tests require a local playground. Restart it without TRUMAN_CLOUD_URL.");

  await page.route(origin + "/access/cloudflare/**", (route) => route.abort());
  await page.route(origin + "/v1/**", (route) => route.abort());
  await page.goto(origin);
}
