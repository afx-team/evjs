import { createExampleTest, expect } from "../fixtures";

// Exercise navigation and route lifecycles across chunk boundaries even though
// these small example modules normally fit in the initial entry.
const test = createExampleTest("complex-routing", {
  routing: { mode: "spa", lazyRoutes: true },
});

test.describe("complex-routing", () => {
  test("renders home page with navigation", async ({ page, baseURL }) => {
    await page.goto(baseURL);

    await expect(page.getByText("evjs Complex Routing Example")).toBeVisible({
      timeout: 10_000,
    });

    // Nav bar should have links
    const nav = page.locator("nav");
    await expect(nav.getByText("Home")).toBeVisible();
    await expect(nav.getByText("Posts")).toBeVisible();
    await expect(nav.getByText("Dashboard")).toBeVisible();
    await expect(nav.getByText("Search")).toBeVisible();
  });

  test("navigates to posts and displays post cards", async ({
    page,
    baseURL,
  }) => {
    await page.goto(baseURL);

    const routeScript = page.waitForResponse(
      (response) =>
        response.request().resourceType() === "script" && response.ok(),
    );
    await page.locator("nav").getByText("Posts").click();
    await routeScript;

    await expect(page.getByRole("heading", { name: "Posts" })).toBeVisible({
      timeout: 10_000,
    });
    await expect(
      page.getByRole("link", { name: "Getting Started with evjs" }),
    ).toBeVisible();
  });

  test("dynamic route params — post detail", async ({ page, baseURL }) => {
    await page.goto(baseURL);

    // Navigate to posts
    await page.locator("nav").getByText("Posts").click();
    await expect(page.getByRole("heading", { name: "Posts" })).toBeVisible({
      timeout: 10_000,
    });

    const postTitle = "Getting Started with evjs";
    const postLink = page.getByRole("link", { name: postTitle });
    await postLink.click();

    // Post detail renders with resolved params
    await expect(page.getByRole("heading", { name: postTitle })).toBeVisible({
      timeout: 5_000,
    });

    // Author link exists (uses typed $username param)
    await expect(page.getByText("by")).toBeVisible();
  });

  test("dynamic route params — user profile via author link", async ({
    page,
    baseURL,
  }) => {
    await page.goto(`${baseURL}/posts`);

    await expect(page.getByRole("heading", { name: "Posts" })).toBeVisible({
      timeout: 10_000,
    });
    await page.getByRole("link", { name: "Getting Started with evjs" }).click();

    // Wait for post detail
    await expect(page.getByText("by")).toBeVisible({ timeout: 5_000 });

    // Click author link — navigates to /users/$username
    const authorLink = page.locator("p").filter({ hasText: "by" }).locator("a");
    await authorLink.click();

    // User profile renders with resolved $username param
    await expect(page.getByText("Back to posts")).toBeVisible({
      timeout: 5_000,
    });
  });

  test("search params — typed search with query", async ({ page, baseURL }) => {
    // Navigate directly with search params
    await page.goto(`${baseURL}/search?q=tutorial`);

    await expect(page.getByRole("heading", { name: "Search" })).toBeVisible({
      timeout: 10_000,
    });

    // Typed search param should be populated in input
    await expect(page.locator('input[name="q"]')).toHaveValue("tutorial");

    // Results should filter based on search param
    await expect(page.getByText('Results for "tutorial"')).toBeVisible();
  });

  test("dashboard — pathless layout with server function loader", async ({
    page,
    baseURL,
  }) => {
    const dashboardPromise = page.waitForResponse(
      (res) =>
        res.url().includes("__evjs/fn") && res.request().method() === "POST",
    );
    await page.goto(`${baseURL}/dashboard`);
    const dashboardResponse = await dashboardPromise;
    expect(dashboardResponse.status()).toBe(200);
    const dashboardData = await dashboardResponse.json();
    expect(dashboardData.result).toEqual(
      expect.objectContaining({
        totalPosts: 5,
        totalUsers: 3,
        tags: expect.arrayContaining(["tutorial", "advanced", "routing"]),
      }),
    );

    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible({
      timeout: 10_000,
    });

    // Stats section loaded via route loader (server function)
    await expect(page.getByRole("heading", { name: "All Tags" })).toBeVisible();

    await expect(page.getByText("5")).toBeVisible();
    await expect(page.getByText("3")).toBeVisible();
  });

  test("redirect — /old-blog redirects to /posts", async ({
    page,
    baseURL,
  }) => {
    await page.goto(`${baseURL}/old-blog`);

    // Should redirect to /posts
    await expect(page.getByRole("heading", { name: "Posts" })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page).toHaveURL(/\/posts/);
  });
});
