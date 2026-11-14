import { cp, mkdir, rm } from "node:fs/promises";

const outputDirectory = new URL("../dist/", import.meta.url);
const rootDirectory = new URL("../", import.meta.url);

await rm(outputDirectory, { recursive: true, force: true });
await mkdir(new URL("favicon/", outputDirectory), { recursive: true });
for (const filename of ["index.html", "styles.css", "app.js"]) {
  await cp(new URL(filename, rootDirectory), new URL(filename, outputDirectory));
}
await cp(
  new URL("favicon/favicon.png", rootDirectory),
  new URL("favicon/favicon.png", outputDirectory),
);
