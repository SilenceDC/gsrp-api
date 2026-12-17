import { readFile, writeFile } from "node:fs/promises";

// Print the selected config path for Wrangler. Keep the generated config next to
// the original so entrypoint and asset paths still resolve relative to the repo.
const mode = process.env.GSRP_BODYCAM_STORAGE ?? "";
if (mode === "" || mode === "false") {
  console.log("wrangler.jsonc");
} else if (mode === "true") {
  const config = JSON.parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  config.r2_buckets = [
    ...(config.r2_buckets ?? []),
    { binding: "BODYCAM_BUCKET", bucket_name: "gsrp-cad-bodycams" },
  ];
  const filename = "wrangler.bodycam.generated.jsonc";
  await writeFile(new URL("../" + filename, import.meta.url), JSON.stringify(config, null, 2) + "\n");
  console.log(filename);
} else {
  throw new Error("Set GSRP_BODYCAM_STORAGE to true, false, or leave it unset.");
}
