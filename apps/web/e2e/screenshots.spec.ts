import { mkdirSync } from "node:fs";
import { type Page, expect, test } from "@playwright/test";
import { freshPin } from "./demo-pin";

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
  await page.waitForURL("**/admin", { timeout: 20_000 });
}

// SSO-only sign-in (LOCAL_LOGIN=off): the page normally hands straight over to the identity provider, so these
// show the states a person actually sees on it: signed out, refused (not in an allowed group), group overage.
const SSO_ONLY = { local: false, oidc: true, oidcLabel: "Sign in with Microsoft", mode: "cloud", accessMode: "pairing" };

for (const w of WIDTHS) {
  test(`sso-only login @${w}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: height(w) });
    await page.route("**/api/auth/config", (r) => r.fulfill({ json: SSO_ONLY }));
    await page.route("**/api/auth/oidc/start**", (r) => r.fulfill({ status: 200, body: "idp" }));
    for (const [name, query, button] of [
      ["01b-login-sso-signed-out", "signed_out=1", "Sign in with Microsoft"],
      ["01c-login-sso-refused", "error=forbidden", "Use a different account"],
      ["01d-login-sso-groups-overage", "error=groups_overage", "Use a different account"],
    ] as const) {
      await page.goto(`/admin/login?${query}`);
      // Base UI renders the <a> with role="button"
      await page.getByRole("button", { name: button }).waitFor({ timeout: 20_000 });
      await expect(page.getByLabel("Password")).toHaveCount(0);
      await shot(page, name, w);
    }
    // Without an error or sign-out the page goes straight to the identity provider.
    await page.goto("/admin/login");
    await page.waitForURL("**/api/auth/oidc/start", { timeout: 20_000 });
  });

  test(`pages @${w}`, async ({ page, browser }) => {
    await page.setViewportSize({ width: w, height: height(w) });

    await page.goto("/admin/login");
    await page.getByRole("button", { name: "Sign in" }).waitFor({ timeout: 20_000 });
    await shot(page, "01-login", w);

    await login(page);
    await page.getByRole("heading", { name: "Sharing now" }).waitFor({ timeout: 20_000 });
    await page.waitForTimeout(1500);
    await shot(page, "02-overview", w);

    if (w < 768) {
      await page.getByRole("button", { name: "Toggle menu" }).click();
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${OUT}/03-menu-${w}.png` });
      await page.keyboard.press("Escape");
    }

    await page.goto("/admin/machines");
    await page.getByText("Main Hall media PC").first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(800);
    await shot(page, "04-machines", w);
    await page.getByRole("button", { name: "Add machine" }).first().click();
    await page.getByRole("dialog").waitFor({ timeout: 20_000 });
    await page.getByLabel("Name").fill(`Library laptop ${w}`);
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/05-machines-add-dialog-${w}.png` });
    await page.getByRole("button", { name: "Add machine" }).last().click();
    await page.getByText("Machine added").waitFor({ timeout: 20_000 });
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/06-machines-added-token-${w}.png` });
    await page.getByRole("button", { name: "Done" }).click();

    await page.getByRole("link", { name: "Main Hall media PC" }).first().click();
    await page.getByText("Pinned screen").first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(800);
    await shot(page, "07-machine-detail-pc", w);

    await page.goto("/admin/machines");
    await page.getByRole("link", { name: "Main Hall laptop" }).first().click();
    await page.getByText("Pinned screen").first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(800);
    await shot(page, "09-machine-detail-laptop", w);

    // Rooms: list, add dialog, detail with QR / PIN, disconnect dialogs, display link.
    await page.goto("/admin/rooms");
    await page.getByText("Committee Room A").first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(800);
    await shot(page, "04b-rooms", w);
    await page.getByRole("button", { name: "Add room" }).first().click();
    await page.getByRole("dialog").waitFor({ timeout: 20_000 });
    await page.getByLabel("Name").fill(`Room ${w}`);
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/04c-rooms-add-dialog-${w}.png` });
    await page.getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("link", { name: "Main Hall", exact: true }).first().click();
    await page.getByText("Link and QR code").first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(800);
    await shot(page, "08-room-detail", w);
    // Disconnect actions (confirm dialogs; cancelled so the seeded codes stay valid for the viewer shots).
    await page.getByRole("button", { name: "Disconnect everyone" }).click();
    await page.getByRole("alertdialog").waitFor({ timeout: 20_000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/08b-room-disconnect-all-${w}.png` });
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("alertdialog").waitFor({ state: "hidden", timeout: 20_000 });
    await page.getByRole("button", { name: "Disconnect + new link" }).click();
    await page.getByRole("alertdialog").waitFor({ timeout: 20_000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/08c-room-disconnect-new-code-${w}.png` });
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("alertdialog").waitFor({ state: "hidden", timeout: 20_000 });

    // (the Main Hall display link is seeded for the public display page; rotate another room's instead)
    await page.goto("/admin/rooms");
    await page.getByRole("link", { name: "Committee Room A" }).first().click();
    await page.getByText("Link and QR code").first().waitFor({ timeout: 20_000 });
    await page.getByRole("button", { name: "Display link" }).click();
    await page.getByText("Entrance display link").waitFor({ timeout: 20_000 });
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/08d-room-display-link-${w}.png` });
    await page.getByRole("button", { name: "Done" }).click();

    await page.goto("/admin/viewers");
    await page.waitForTimeout(800);
    await shot(page, "10-viewers", w);

    // Public pages in a fresh context (no admin cookie).
    // One client address per width (CF-Connecting-IP; the CI screenshots stack sets TRUST_PROXY=true) so the
    // per-address wrong-code limit (10 a minute) is not shared by the widths running at once.
    const ctx = await browser.newContext({
      viewport: { width: w, height: height(w) },
      extraHTTPHeaders: { "cf-connecting-ip": `198.51.100.${w % 250}` },
    });
    const p = await ctx.newPage();
    await p.goto("/");
    await shot(p, "11-home", w);
    // Start page: a wrong PIN shows the error; a right one (press-pc, see seed-demo.ts) pairs and opens the screen.
    await p.getByLabel("Code").fill("AAAA");
    await p.getByText("No screen has this PIN").waitFor({ timeout: 20_000 });
    await shot(p, "11b-home-wrong-code", w);
    // The code of the minute that just ended: "That code just changed".
    await p.getByLabel("Code").fill("");
    await p.getByLabel("Code").fill(await freshPin("press-pc", 1));
    await p.getByText("That code just changed").waitFor({ timeout: 20_000 });
    await shot(p, "11c-home-code-changed", w);
    await p.getByLabel("Code").fill("");
    await p.getByLabel("Code").fill((await freshPin("press-pc")).toLowerCase());
    await p.waitForURL("**/s/press-pc", { timeout: 20_000 });
    expect(new URL(p.url()).pathname).toBe("/s/press-pc");
    await expect(p.getByRole("link", { name: /admin/i })).toHaveCount(0);
    // Pairing (seeded codes, see seed-demo.ts): no session -> code form; a wrong QR code -> form with the error.
    await p.goto("/s/k7m2");
    await p.getByText("Enter the PIN on the screen").waitFor({ timeout: 20_000 });
    await shot(p, "12-viewer-code-entry", w);
    await p.goto("/s/k7m2?c=AAAAAA"); // older links: ?c= still pairs
    await p.getByText("That code is not right").waitFor({ timeout: 20_000 });
    await shot(p, "12b-viewer-wrong-code", w);
    await p.goto(`/s/k7m2/${await freshPin("k7m2", 1)}`); // a QR scanned just after the code changed
    await p.getByText("That code just changed").waitFor({ timeout: 20_000 });
    await shot(p, "12c-viewer-code-changed", w);
    await p.goto(`/s/w9rd/${await freshPin("w9rd")}`);
    await p.waitForTimeout(1500);
    // Paired from the link: the code is gone from the address bar.
    expect(new URL(p.url()).pathname).toBe("/s/w9rd");
    await shot(p, "13-viewer-waiting", w);
    await p.goto(`/s/hall-pc/${await freshPin("hall-pc")}?diag=1`);
    await p.waitForTimeout(1500);
    await shot(p, "14-viewer-connecting-diagnostics", w);
    // Zoomed in (wheel here; pinch on phones) with the reset pill, then full screen (rotated on upright phones).
    await p.goto("/s/hall-pc");
    await p.waitForTimeout(1000);
    await p.mouse.move(w / 2, height(w) / 2);
    await p.mouse.wheel(0, -400);
    await p.getByText("× · Reset").waitFor({ timeout: 20_000 });
    await shot(p, "16-viewer-zoomed", w);
    await p.getByRole("button", { name: "Full screen" }).click();
    await p.getByRole("button", { name: "Exit full screen" }).waitFor({ timeout: 20_000 });
    await shot(p, "17-viewer-fullscreen", w);
    await p.getByRole("button", { name: "Exit full screen" }).click();
    await p.goto(`/display/hall-pc#${DISPLAY_KEY}`);
    await p.getByText("Watch on your phone").waitFor({ timeout: 20_000 });
    await shot(p, "15-entrance-display", w);
    await ctx.close();
  });
}
