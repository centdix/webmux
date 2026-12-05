import { chromium } from "playwright";
import { readFileSync, writeFileSync } from "node:fs";
const url = process.argv[2];
const file = process.argv[3];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const logs: string[] = [];
page.on("console", (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
let navigations = 0;
page.on("framenavigated", (f) => {
  if (f === page.mainFrame()) navigations++;
});
const t = performance.now();
await page.goto(url, { waitUntil: "networkidle" });
console.log("load ms", (performance.now() - t).toFixed(0));
await page.waitForTimeout(1500);
const text = await page.evaluate(() => document.body.innerText.slice(0, 300));
console.log("body text:", JSON.stringify(text));
await page.screenshot({ path: process.argv[4] + "-before.png" });
// set a marker to detect full reload vs HMR
await page.evaluate(() => ((window as any).__marker = 42));
const src = readFileSync(file, "utf8");
const t2 = performance.now();
writeFileSync(file, src.replace("Open Session", "Open Session HMR-PROBE"));
try {
  await page.waitForFunction(() => document.body.innerText.includes("HMR-PROBE"), null, {
    timeout: 10000,
    polling: 20,
  });
  console.log("hmr update visible ms", (performance.now() - t2).toFixed(0));
} catch {
  console.log("hmr probe NOT visible after 10s");
}
const marker = await page.evaluate(() => (window as any).__marker);
console.log("marker kept (no full reload):", marker === 42, "navigations:", navigations);
await page.screenshot({ path: process.argv[4] + "-after.png" });
writeFileSync(file, src);
await page.waitForTimeout(1500);
console.log("probe gone after revert:", !(await page.evaluate(() => document.body.innerText.includes("HMR-PROBE"))));
console.log(logs.slice(0, 30).join("\n"));
await browser.close();
