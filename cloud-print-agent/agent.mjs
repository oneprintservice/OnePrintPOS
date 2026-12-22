import http from "node:http";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { initializeApp, applicationDefault } from "firebase-admin/app";
import { getDatabase } from "firebase-admin/database";
import { getStorage } from "firebase-admin/storage";
import { chromium } from "playwright";
import QRCode from "qrcode";

const DATABASE_URL = process.env.FIREBASE_DATABASE_URL;
const STORAGE_BUCKET = process.env.FIREBASE_STORAGE_BUCKET;
const PRINTER_NAME = (process.env.PRINTER_NAME || "").trim();
const PDF_URL_TTL_SECONDS = Math.max(300, Number(process.env.PDF_URL_TTL_SECONDS || 86400));
const MAX_HTML_BYTES = Math.max(65536, Number(process.env.MAX_HTML_BYTES || 524288));

if (!DATABASE_URL || !STORAGE_BUCKET) {
  throw new Error("FIREBASE_DATABASE_URL dan FIREBASE_STORAGE_BUCKET wajib diisi.");
}

initializeApp({
  credential: applicationDefault(),
  databaseURL: DATABASE_URL,
  storageBucket: STORAGE_BUCKET
});

const db = getDatabase();
const bucket = getStorage().bucket();
const activeJobs = new Set();
let browserPromise;

function log(...args) {
  console.log(new Date().toISOString(), "[oneprint-cloud-print]", ...args);
}

function safeFilePart(value) {
  return String(value || "nota").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
}

function runCommand(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => stdout += chunk);
    child.stderr.on("data", chunk => stderr += chunk);
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || stdout.trim() || command + " exit " + code));
    });
  });
}

async function getBrowser() {
  if (!browserPromise) {
    browserPromise = chromium.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"]
    });
  }
  return browserPromise;
}

function insertQr(html, nomor) {
  const trackingUrl = "https://oneprintservice.web.id/tracking.html?tt=" + encodeURIComponent(nomor || "");
  return QRCode.toDataURL(trackingUrl, { width: 110, margin: 0, errorCorrectionLevel: "M" })
    .then(dataUrl => html.replace(
      '<div id="qr-print"></div>',
      '<img id="qr-print" alt="QR tracking" src="' + dataUrl + '" style="width:110px;height:110px;object-fit:contain">'
    ));
}

async function renderPdf(request, jobId) {
  const html = String(request.html || "");
  if (!html || Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) {
    throw new Error("Dokumen kosong atau melebihi batas ukuran.");
  }

  const withQr = await insertQr(html, request.nomor || "");
  const browser = await getBrowser();
  const page = await browser.newPage({ viewport: { width: 794, height: 1123 }, deviceScaleFactor: 1 });
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "oneprint-"));
  const pdfPath = path.join(tempDir, safeFilePart(jobId) + ".pdf");

  try {
    await page.setJavaScriptEnabled(false);
    await page.route("**/*", route => {
      const url = route.request().url();
      if (url === "https://oneprintservice.web.id/assets/logos.png" || url.startsWith("data:")) return route.continue();
      return route.abort();
    });
    await page.setContent(withQr, { waitUntil: "networkidle", timeout: 30000 });
    await page.emulateMedia({ media: "print" });
    await page.evaluate(async () => {
      const images = Array.from(document.images);
      await Promise.all(images.map(img => img.complete ? Promise.resolve() : new Promise(resolve => {
        img.addEventListener("load", resolve, { once: true });
        img.addEventListener("error", resolve, { once: true });
      })));
    });
    await page.pdf({
      path: pdfPath,
      format: "A5",
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: "5mm", right: "5mm", bottom: "5mm", left: "5mm" }
    });
    return { pdfPath, tempDir };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  } finally {
    await page.close();
  }
}

async function submitToCups(pdfPath) {
  const args = [];
  if (PRINTER_NAME) args.push("-d", PRINTER_NAME);
  args.push("-o", "media=A5", "-o", "sides=one-sided", pdfPath);
  const output = await runCommand("lp", args);
  return output || "Perintah diterima CUPS.";
}

async function publishPdf(pdfPath, uid, jobId, nomor) {
  const objectPath = "print-exports/" + safeFilePart(uid) + "/" + safeFilePart(jobId) + ".pdf";
  const file = bucket.file(objectPath);
  const buffer = await readFile(pdfPath);
  await file.save(buffer, {
    resumable: false,
    metadata: {
      contentType: "application/pdf",
      contentDisposition: 'attachment; filename="OnePrint-' + safeFilePart(nomor) + '.pdf"',
      metadata: { ownerUid: uid, jobId }
    }
  });
  const [downloadUrl] = await file.getSignedUrl({
    action: "read",
    expires: Date.now() + PDF_URL_TTL_SECONDS * 1000
  });
  return { downloadUrl, objectPath };
}

async function processJob(uid, jobId) {
  const identity = uid + "/" + jobId;
  if (activeJobs.has(identity)) return;
  activeJobs.add(identity);

  const jobRef = db.ref("printRequests/" + uid + "/" + jobId);
  const requestRef = jobRef.child("request");
  const statusRef = jobRef.child("status");

  try {
    const requestSnap = await requestRef.once("value");
    if (!requestSnap.exists()) return;
    const request = requestSnap.val() || {};

    if (request.requestedBy !== uid) throw new Error("UID peminta tidak cocok.");
    if (!["print", "pdf"].includes(request.kind)) throw new Error("Jenis pekerjaan tidak dikenal.");

    const current = await statusRef.once("value");
    const currentState = current.val()?.state;
    if (["processing", "submitted", "completed", "failed"].includes(currentState)) return;

    await statusRef.set({ state: "processing", startedAt: Date.now(), agent: os.hostname() });

    const rendered = await renderPdf(request, jobId);
    try {
      if (request.kind === "pdf") {
        const result = await publishPdf(rendered.pdfPath, uid, jobId, request.nomor);
        await statusRef.set({
          state: "completed",
          completedAt: Date.now(),
          downloadUrl: result.downloadUrl,
          objectPath: result.objectPath
        });
        log("PDF siap", identity);
      } else {
        const cupsOutput = await submitToCups(rendered.pdfPath);
        await statusRef.set({
          state: "submitted",
          completedAt: Date.now(),
          cupsOutput
        });
        log("Dokumen dikirim ke CUPS", identity, cupsOutput);
      }
    } finally {
      await rm(rendered.tempDir, { recursive: true, force: true });
    }
  } catch (error) {
    log("Gagal", identity, error?.message || error);
    await statusRef.set({
      state: "failed",
      failedAt: Date.now(),
      message: String(error?.message || "Pekerjaan gagal").slice(0, 500)
    }).catch(() => {});
  } finally {
    activeJobs.delete(identity);
  }
}

function watchQueue() {
  const root = db.ref("printRequests");
  root.on("child_added", userSnap => {
    const uid = userSnap.key;
    if (!uid) return;
    const userQueue = root.child(uid);
    userQueue.on("child_added", jobSnap => {
      const jobId = jobSnap.key;
      if (jobId) processJob(uid, jobId).catch(error => log("Worker error", error));
    });
  }, error => {
    log("Queue listener error", error.message);
    process.exitCode = 1;
  });
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true, service: "oneprint-cloud-print-agent", host: os.hostname() }));
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: false, message: "Not found" }));
});

const HEALTH_PORT = Number(process.env.HEALTH_PORT || 18182);
server.listen(HEALTH_PORT, "127.0.0.1", () => log("Health endpoint aktif di 127.0.0.1:" + HEALTH_PORT));
watchQueue();

async function shutdown() {
  log("Menutup agent...");
  server.close();
  try {
    const browser = await browserPromise;
    await browser?.close();
  } catch {}
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
