import fs from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";

const isWatch = process.argv.includes("--watch");
const rootDir = process.cwd();
const distDir = path.join(rootDir, "dist");

fs.mkdirSync(distDir, { recursive: true });

function buildUiHtml(bundledJs, cssText) {
  const template = fs.readFileSync(path.join(rootDir, "src", "ui.html"), "utf8");
  return template
    .replace("/*__INLINE_CSS__*/", () => cssText)
    .replace("/*__INLINE_JS__*/", () => bundledJs);
}

async function bundleOnce() {
  const start = Date.now();

  // 1. Figma plugin sandbox code (ES2017 target for maximum Figma VM compatibility)
  await esbuild.build({
    entryPoints: [path.join(rootDir, "src", "code.ts")],
    bundle: true,
    format: "iife",
    target: "es2017",
    outfile: path.join(distDir, "code.js"),
    minify: !isWatch,
    sourcemap: false,
  });

  // 2. UI bundle (inlined into dist/ui.html so zero external asset loading is needed)
  const uiResult = await esbuild.build({
    entryPoints: [path.join(rootDir, "src", "ui.ts")],
    bundle: true,
    format: "iife",
    target: "es2020",
    write: false,
    minify: !isWatch,
    sourcemap: false,
  });

  const bundledJs = uiResult.outputFiles[0].text;
  const cssText = fs.readFileSync(path.join(rootDir, "src", "ui.css"), "utf8");
  const finalHtml = buildUiHtml(bundledJs, cssText);
  fs.writeFileSync(path.join(distDir, "ui.html"), finalHtml, "utf8");

  const codeKb = (fs.statSync(path.join(distDir, "code.js")).size / 1024).toFixed(1);
  const uiKb = (fs.statSync(path.join(distDir, "ui.html")).size / 1024).toFixed(1);
  console.log(
    `Built PressReady PDF in ${Date.now() - start}ms -> dist/code.js (${codeKb} KB), dist/ui.html (${uiKb} KB)`
  );
}

async function main() {
  await bundleOnce();
  if (isWatch) {
    console.log("Watching src/ for changes...");
    fs.watch(path.join(rootDir, "src"), { recursive: true }, async () => {
      try {
        await bundleOnce();
      } catch (err) {
        console.error("Build error:", err);
      }
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
