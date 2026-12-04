// Nhúng assets/index.html vào worker.mjs (khối PAGE_B64 giữa hai marker).
// Chạy lại mỗi khi assets/index.html thay đổi:  node tools/embed-page.mjs
// Đồng thời tính PAGE_VER (hash của trang) và ghi cả vào trang (thay
// __PAGE_VER__) lẫn worker — app đang mở so hai giá trị này để hiện
// nút "Update" khi có bản mới.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const template = readFileSync(join(root, "assets", "index.html"), "utf8");

// djb2 over the template (which still holds the __PAGE_VER__ placeholder),
// so the version changes exactly when the page content changes.
let h = 5381;
for (let i = 0; i < template.length; i++) h = ((h << 5) + h + template.charCodeAt(i)) >>> 0;
const ver = h.toString(16).padStart(8, "0");

const html = Buffer.from(template.replaceAll("__PAGE_VER__", ver), "utf8");
const b64 = html.toString("base64");
const chunks = [];
for (let i = 0; i < b64.length; i += 1000) chunks.push(JSON.stringify(b64.slice(i, i + 1000)));
const block =
  "// __PAGE_DATA_START__  (tools/embed-page.mjs ghi đè khối này từ assets/index.html)\n" +
  "const PAGE_VER = " + JSON.stringify(ver) + ";\n" +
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
console.log("Đã nhúng " + html.length + " byte HTML (" + b64.length + " ký tự base64), PAGE_VER=" + ver + " vào worker.mjs");
