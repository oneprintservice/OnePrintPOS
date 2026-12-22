import { auth, db } from "../core/firebase.js";
import { buildReceiptDocument } from "./receipt.js";

const QUEUE_ROOT = "printRequests";

function waitForJob(uid, jobId, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    const ref = db.ref(`${QUEUE_ROOT}/${uid}/${jobId}/status`);
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ref.off("value", onValue);
      error ? reject(error) : resolve(value);
    };
    const onValue = snapshot => {
      const status = snapshot.val() || {};
      if (status.state === "failed") {
        finish(new Error(status.message || "Pekerjaan cetak gagal."));
      } else if (status.state === "submitted" || status.state === "completed") {
        finish(null, status);
      }
    };
    const timer = setTimeout(() => finish(null, { state: "queued-timeout" }), timeoutMs);
    ref.on("value", onValue, error => finish(error));
  });
}

export async function enqueueReceiptJob(data, tipe = "nota", kind = "print") {
  const user = auth.currentUser;
  if (!user) throw new Error("Sesi login tidak ditemukan. Silakan login kembali.");
  if (!["print", "pdf"].includes(kind)) throw new Error("Jenis pekerjaan tidak valid.");

  const nomor = String(data?.nomor || "").trim();
  if (!nomor) throw new Error("Nomor nota tidak ditemukan.");

  const html = buildReceiptDocument(data, tipe);
  const queue = db.ref(`${QUEUE_ROOT}/${user.uid}`);
  const jobRef = queue.push();
  const jobId = jobRef.key;
  if (!jobId) throw new Error("Tidak dapat membuat ID pekerjaan.");

  await jobRef.child("request").set({
    kind,
    html,
    tipe,
    nomor,
    requestedBy: user.uid,
    requestedAt: Date.now(),
    source: "oneprint-webpos"
  });

  const status = await waitForJob(user.uid, jobId);
  if (status.state === "queued-timeout") {
    return {
      ok: true,
      queued: true,
      jobId,
      message: kind === "pdf"
        ? "Permintaan PDF masih menunggu server."
        : "Perintah cetak masih menunggu server."
    };
  }

  if (kind === "pdf") {
    if (!status.downloadUrl) throw new Error("PDF selesai dibuat, tetapi tautan unduhan tidak tersedia.");
    const link = document.createElement("a");
    link.href = status.downloadUrl;
    link.target = "_blank";
    link.rel = "noopener";
    link.download = `OnePrint-${nomor}.pdf`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    return { ok: true, jobId, message: "PDF siap diunduh." };
  }

  return {
    ok: true,
    jobId,
    message: "Pekerjaan diterima antrean printer server. " + (status.cupsOutput || "")
  };
}
