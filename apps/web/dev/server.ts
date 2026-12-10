import { join, normalize } from "node:path";
import { build, distDir } from "../build.ts";
import {
  createFakeApi,
  SECURITY_HEADERS,
  type StreamData,
} from "./fake-api.ts";

// Serves the built web UI and the fake API on one origin, like the real
// server. Every response has the spec's strict Content-Security-Policy, so a
// page that needs an inline script or inline style fails here too.
//
// Set WEB_ORIGIN to the origin the browser uses when it is not this server's
// own URL, such as a proxy in front of it.

await build(["index.html", "dev/events.html"]);
const fake = createFakeApi();

async function staticFile(pathname: string): Promise<Response | null> {
  if (pathname.includes("..")) return null;
  const file = Bun.file(join(distDir, normalize(pathname)));
  if (pathname === "/" || !(await file.exists())) return null;
  return new Response(file, { headers: SECURITY_HEADERS });
}

const server = Bun.serve<StreamData>({
  port: Number(process.env.PORT ?? 5173),
  async fetch(request, server) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/api/")) return fake.handle(request, server);
    if (pathname === "/dev/expire-reauth" && request.method === "POST") {
      fake.expireRecentAuth();
      return new Response(null, { status: 204 });
    }
    if (pathname === "/dev/events") {
      return (await staticFile("/dev/events.html")) ?? new Response(null);
    }
    const file = await staticFile(pathname);
    if (file) return file;
    // Every other path is a screen of the single-page app.
    return new Response(Bun.file(join(distDir, "index.html")), {
      headers: SECURITY_HEADERS,
    });
  },
  websocket: fake.websocket,
});

console.log(`Web UI dev server on ${server.url}`);
