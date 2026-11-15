// Nhúng assets/index.html vào worker.mjs (khối PAGE_B64 giữa hai marker).
// Chạy lại mỗi khi assets/index.html thay đổi:  node tools/embed-page.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "assets", "index.html"));
const b64 = html.toString("base64");
const chunks = [];
for (let i = 0; i < b64.length; i += 1000) chunks.push(JSON.stringify(b64.slice(i, i + 1000)));
const block =
  "// __PAGE_DATA_START__  (tools/embed-page.mjs ghi đè khối này từ assets/index.html)\n" +
  "const PAGE_B64 =\n" + chunks.join(" +\n") + ";\n" +
  "// __PAGE_DATA_END__";

const workerPath = join(root, "worker.mjs");
const src = readFileSync(workerPath, "utf8");
const re = /\/\/ __PAGE_DATA_START__[\s\S]*?\/\/ __PAGE_DATA_END__/;
if (!re.test(src)) {
  console.error("Không tìm thấy marker __PAGE_DATA_START__/__PAGE_DATA_END__ trong worker.mjs");
  process.exit(1);
}
writeFileSync(workerPath, src.replace(re, block));
console.log("Đã nhúng " + html.length + " byte HTML (" + b64.length + " ký tự base64) vào worker.mjs");
