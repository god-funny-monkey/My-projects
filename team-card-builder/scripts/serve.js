// 极简静态文件服务器（纯 Node 标准库，零依赖）
// 用途：在浏览器里打开团队名片台模板（浏览器默认禁止 file:// 直开）。
// 用法：node serve.js <目录> <端口>
const http = require("http");
const fs = require("fs");
const path = require("path");

const ROOT = process.argv[2] || ".";
const PORT = parseInt(process.argv[3] || "8788", 10);
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
};

http.createServer((req, res) => {
  let urlPath = decodeURIComponent(req.url.split("?")[0]);
  if (urlPath === "/") urlPath = "/index.html";
  const file = path.join(ROOT, urlPath);
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end("Not Found"); return; }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    res.end(data);
  });
}).listen(PORT, "127.0.0.1", () => {
  console.log("Serving " + ROOT + " on http://127.0.0.1:" + PORT);
});