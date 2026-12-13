import { mkdirSync } from "node:fs";
import { type Page, expect, test } from "@playwright/test";

const OUT = process.env.SCREENSHOT_DIR ?? "screenshots";
const WIDTHS = [360, 390, 412, 768, 1024, 1440, 1920];
const height = (w: number) => (w < 600 ? 800 : w < 1100 ? 1024 : w < 1600 ? 900 : 1080);
const EMAIL = process.env.ADMIN_EMAIL ?? "admin@example.org";
const PASSWORD = process.env.ADMIN_PASSWORD ?? "screenshots-password";
const DISPLAY_KEY = process.env.SEED_DISPLAY_KEY ?? "display-key-for-screenshots";

mkdirSync(OUT, { recursive: true });

async function shot(page: Page, name: string, w: number) {
  await page.waitForTimeout(400);
  // No horizontal page scroll at any width.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, `${name} @${w}: horizontal overflow ${overflow}px`).toBeLessThanOrEqual(0);
  await page.screenshot({ path: `${OUT}/${name}-${w}.png`, fullPage: true });
}

async function login(page: Page) {
  await page.goto("/admin/login");
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/admin");
}

for (const w of WIDTHS) {
  test(`pages @${w}`, async ({ page, browser }) => {
    await page.setViewportSize({ width: w, height: height(w) });

    await page.goto("/admin/login");
    await page.getByRole("button", { name: "Sign in" }).waitFor();
    await shot(page, "01-login", w);

    await login(page);
    await page.getByText("Live now").waitFor();
    await page.waitForTimeout(1500);
    await shot(page, "02-overview", w);

    if (w < 768) {
      await page.getByRole("button", { name: "Toggle menu" }).click();
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${OUT}/03-menu-${w}.png` });
      await page.keyboard.press("Escape");
    }

    await page.goto("/admin/rooms");
    await page.getByText("Main Hall").first().waitFor();
    await shot(page, "04-rooms", w);
    await page.getByRole("button", { name: "New room" }).first().click();
    await page.getByRole("dialog").waitFor();
    await page.getByLabel("Name").fill("Library Hall");
    await page.screenshot({ path: `${OUT}/05-rooms-new-dialog-${w}.png` });
    await page.keyboard.press("Escape");

    await page.getByRole("link", { name: "Main Hall" }).first().click();
    await page.getByText("Live source").waitFor();
    await page.waitForTimeout(800);
    await shot(page, "06-room-detail", w);
    await page.getByRole("button", { name: "Add" }).click();
    await page.getByRole("dialog").waitFor();
    await page.screenshot({ path: `${OUT}/07-room-add-sender-${w}.png` });
    await page.getByRole("button", { name: "Create token" }).click();
    await page.getByText("Sender token").waitFor();
    await page.screenshot({ path: `${OUT}/08-room-sender-token-${w}.png` });
    await page.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: "Display link" }).click();
    await page.getByText("Entrance display link").waitFor();
    await page.screenshot({ path: `${OUT}/09-room-display-link-${w}.png` });
    await page.getByRole("button", { name: "Done" }).click();

    await page.goto("/admin/devices");
    await page.getByText("Main Hall laptop").first().waitFor();
    await shot(page, "10-senders", w);

    await page.goto("/admin/sessions");
    await page.waitForTimeout(800);
    await shot(page, "11-viewers", w);

    // Public pages in a fresh context (no admin cookie).
    const ctx = await browser.newContext({ viewport: { width: w, height: height(w) } });
    const p = await ctx.newPage();
    await p.goto("/");
    await shot(p, "12-home", w);
    await p.goto("/r/room-a?e=expired");
    await p.getByText("This QR code has expired").waitFor();
    await shot(p, "13-viewer-expired", w);
    await p.goto("/j/press");
    await p.waitForURL("**/r/press");
    await p.waitForTimeout(1500);
    await shot(p, "14-viewer-waiting", w);
    await p.goto("/r/main-hall?diag=1");
    await p.waitForTimeout(1500);
    await shot(p, "15-viewer-connecting-diagnostics", w);
    await p.goto(`/display/main-hall#${DISPLAY_KEY}`);
    await p.getByText("Watch on your phone").waitFor();
    await shot(p, "16-entrance-display", w);
    await ctx.close();
  });
}
