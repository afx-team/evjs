import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { reserveClientDevMiddlewareUpstreamPort } from "@evjs/ev/_internal/build";
import { expect, test } from "@playwright/test";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("the open tab reloads on Session replacement and continues receiving HMR", async ({
  page,
}) => {
  const cwd = await fs.mkdtemp(path.join(root, ".test-dev-session-"));
  const home = path.join(cwd, "src/pages/page.tsx");
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await fs.mkdir(path.dirname(home), { recursive: true });
    await fs.writeFile(
      path.join(cwd, "package.json"),
      '{"name":"dev-session","private":true}',
    );
    await fs.copyFile(
      path.join(root, "examples/basic/index.html"),
      path.join(cwd, "index.html"),
    );
    const [port, serverPort] = await Promise.all([
      reserveClientDevMiddlewareUpstreamPort(),
      reserveClientDevMiddlewareUpstreamPort(),
    ]);
    await fs.writeFile(
      path.join(cwd, "ev.config.ts"),
      `export default { routing: { mode: "spa" }, dev: { https: false, port: ${port} }, server: { dev: { port: ${serverPort} } } };`,
    );
    await fs.writeFile(
      home,
      "export default function Home(){return <h1>first</h1>}",
    );
    child = spawn(
      process.execPath,
      [path.join(root, "packages/cli/bin/ev.js"), "dev", "--no-shortcuts"],
      { cwd },
    );
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on("data", (chunk) => {
        output += String(chunk);
      });
    }
    const origin = () =>
      /App listening at:\s+Local: (http:\/\/[^\s]+)/.exec(output)?.[1];
    await expect
      .poll(
        () => {
          if (child?.exitCode != null) throw new Error(output);
          return origin();
        },
        { timeout: 20000 },
      )
      .toBeTruthy();
    await page.goto(String(origin()));
    await expect(page.getByRole("heading", { name: "first" })).toBeVisible();
    const sessionScript = page.locator("script[data-session]");
    const initialSession = await sessionScript.getAttribute("data-session");
    expect(initialSession).toBeTruthy();
    const added = path.join(cwd, "src/apis/added");
    const reload = page.waitForEvent(
      "framenavigated",
      (frame) => frame === page.mainFrame(),
    );
    await fs.mkdir(added, { recursive: true });
    await fs.writeFile(
      path.join(added, "api.ts"),
      "export const GET = () => new Response('added');",
    );
    await reload;
    // Native HMR can reload the old document before the framework publishes
    // the new route. Wait for the committed HTML before testing a separate edit.
    await expect
      .poll(async () => {
        const session = await sessionScript.getAttribute("data-session");
        return Boolean(session && session !== initialSession);
      })
      .toBe(true);
    await expect(page.getByRole("heading", { name: "first" })).toBeVisible();
    expect(new URL(page.url()).origin).toBe(origin());
    expect(await (await page.request.get(`${origin()}/added`)).text()).toBe(
      "added",
    );
    const documentStarted = await page.evaluate(() => performance.timeOrigin);
    await fs.writeFile(
      home,
      "export default function Home(){return <h1>second</h1>}",
    );
    await expect(page.getByRole("heading", { name: "second" })).toBeVisible();
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(
      documentStarted,
    );
  } finally {
    if (child && child.exitCode === null && !child.signalCode) {
      const done = once(child, "exit");
      const stopping = child;
      const kill = setTimeout(() => stopping.kill("SIGKILL"), 5000);
      child.kill("SIGTERM");
      try {
        await done;
      } finally {
        clearTimeout(kill);
      }
    }
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
