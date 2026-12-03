import type { IncomingMessage, ServerResponse } from "node:http";
import type { HtmlDocument } from "../../../plugin/index.js";

const scriptPath = "/.well-known/evjs/session.js";
const eventsPath = "/.well-known/evjs/session";
export const devSessionStartingMessage =
  "[evjs] Development session is starting.";

export function addDevSessionScript(
  doc: HtmlDocument,
  sessionId: string,
): void {
  const script = doc.createElement("script");
  script.setAttribute("src", scriptPath);
  script.setAttribute("data-session", sessionId);
  script.setAttribute("defer", "");
  doc.head?.appendChild(script);
}

// Follow only visible documents. Hidden tabs release their HTTP stream and
// check the current Session immediately when they become visible again.
const client = `(() => {
  const script = document.currentScript;
  if (!script || !window.EventSource) return;
  const url = new URL("${eventsPath}", script.src);
  if (url.origin !== location.origin) return;
  const session = script.dataset.session;
  let stream;
  function disconnect() {
    stream?.close();
    stream = undefined;
  }
  function connect() {
    if (document.hidden) return disconnect();
    if (stream) return;
    stream = new EventSource(url);
    stream.onmessage = (event) => {
      if (event.data === session) return;
      disconnect();
      location.reload();
    };
  }
  document.addEventListener("visibilitychange", connect);
  window.addEventListener("pagehide", disconnect);
  window.addEventListener("pageshow", connect);
  connect();
})();`;

export function createDevSessionNotifications() {
  const streams = new Set<ServerResponse>();
  let sessionId: string | undefined;
  return {
    startingDocument(request: IncomingMessage): string | undefined {
      if (
        request.method === "GET" &&
        request.headers.accept?.includes("text/html")
      ) {
        return `<!doctype html><meta charset="utf-8"><title>Starting evjs</title><script src="${scriptPath}" defer></script><p>${devSessionStartingMessage}</p>`;
      }
    },
    handle(request: IncomingMessage, response: ServerResponse): boolean {
      if (request.method !== "GET") return false;
      if (request.url === scriptPath) {
        response.writeHead(200, {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(client);
        return true;
      }
      if (request.url !== eventsPath) return false;
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
      });
      response.write("retry: 100\n\n");
      if (sessionId) response.write(`data: ${sessionId}\n\n`);
      streams.add(response);
      response.once("close", () => streams.delete(response));
      return true;
    },
    update(id?: string) {
      sessionId = id;
      if (id) {
        for (const stream of streams) stream.write(`data: ${id}\n\n`);
      }
    },
  };
}
