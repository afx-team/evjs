import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("SPA page changes update the open tab and API runtime while HMR stays active", async ({
  page,
}) => {
  const cwd = await fs.mkdtemp(path.join(root, ".test-dev-spa-page-"));
  const home = path.join(cwd, "src/pages/page.tsx");
  const api = path.join(cwd, "src/apis/probe/api.ts");
  // The CLI reserves and scans its preferred ports. Keep them outside the
  // ephemeral range used by concurrent browser connections.
  const clientPort = randomInt(10_000, 30_000);
  const apiPort = clientPort + 1;
  const writeConfig = (basepath?: string) =>
    fs.writeFile(
      path.join(cwd, "ev.config.ts"),
      `export default ${JSON.stringify({
        routing: { mode: "spa", basepath },
        dev: { port: clientPort, https: false },
        server: { dev: { port: apiPort, https: false } },
      })};`,
    );
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await fs.mkdir(path.dirname(home), { recursive: true });
    await fs.mkdir(path.dirname(api), { recursive: true });
    await fs.writeFile(
      api,
      "export const GET = () => Response.json({ pid: process.pid, routes: globalThis.__EVJS_FRAMEWORK_RUNTIME__.routing.routes.map(route => route.path) });",
    );
    await fs.writeFile(
      path.join(cwd, "package.json"),
      '{"name":"dev-session","private":true}',
    );
    await fs.copyFile(
      path.join(root, "examples/basic/index.html"),
      path.join(cwd, "index.html"),
    );
    await writeConfig();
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
    const probe = async () => {
      const response = await page.request.get(`${origin()}/probe`);
      return response.ok() ? response.json() : {};
    };
    const { pid } = await probe();
    expect(pid).toEqual(expect.any(Number));
    const added = path.join(cwd, "src/pages/added");
    const reload = page.waitForEvent(
      "framenavigated",
      (frame) => frame === page.mainFrame(),
    );
    await fs.mkdir(added);
    await fs.writeFile(
      path.join(added, "page.tsx"),
      "export default function Added(){return <p>added</p>}",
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
    expect(await probe()).toEqual({ pid, routes: ["/", "/added"] });
    expect(new URL(page.url()).origin).toBe(origin());
    const documentStarted = await page.evaluate(() => performance.timeOrigin);
    await fs.writeFile(
      home,
      "export default function Home(){return <h1>second</h1>}",
    );
    await expect(page.getByRole("heading", { name: "second" })).toBeVisible();
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(
      documentStarted,
    );
    await fs.writeFile(
      api,
      "export const GET = () => Response.json({ pid: process.pid, edited: true });",
    );
    await expect.poll(probe).toEqual({ pid: expect.any(Number), edited: true });
    const editedPid = (await probe()).pid;
    expect(editedPid).not.toBe(pid);
    const replaced = page.waitForEvent(
      "framenavigated",
      (frame) => frame === page.mainFrame(),
    );
    await writeConfig("/shifted");
    await replaced;
    await page.goto(`${origin()}/shifted`);
    await expect(page.getByRole("heading", { name: "second" })).toBeVisible();
    expect((await probe()).pid).not.toBe(editedPid);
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
