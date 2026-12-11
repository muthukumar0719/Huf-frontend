// VITE_API_URL wins when set at build time; otherwise a production build uses the live API Gateway
// and `npm run dev` uses the local server.
const API =
  import.meta.env.VITE_API_URL ||
  (import.meta.env.PROD ? 'https://68oiix3z2e.execute-api.ap-south-1.amazonaws.com/api' : 'http://localhost:5000/api');

async function call(path, options){
  let res;
  try { res = await fetch(`${API}${path}`, options); }
  catch (e) { throw new Error(`Could not reach the server at ${API} (${e.message}).`); }
  const data = await res.json().catch(()=>({}));
  if(!res.ok){
    const err = new Error(data.message || `Request failed with status ${res.status}.`);
    err.status = res.status;
    err.code = data.code;
    throw err;
  }
  return data;
}

/* ---------- Presigned S3 upload (documents too large for the API Gateway / Lambda limit) ---------- */
// Documents the server accepts through POST /:id/documents/upload-url. Everything else
// (co-parcener and seal signatures) is always sent as multipart.
const S3_DOCUMENTS = {
  hufPanFile: 'HUF PAN',
  kartaPanFile: 'Karta PAN',
  bankStatement: 'Bank statement',
  hufDeed: 'HUF deed',
  kartaAadhaarFile: 'Karta Aadhaar card',
};
const CONTENT_TYPES = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png' };
// The type is taken from the extension (already checked by the form), not file.type, which some
// browsers leave empty or report as image/jpg. S3 refuses a PUT whose type differs from the signed one.
const contentTypeOf = (file) =>
  CONTENT_TYPES[String(file.name).split('.').pop().toLowerCase()] || file.type || 'application/octet-stream';

// Set once the server answers 501 (no S3 bucket, e.g. local development): the rest of the session
// uses the multipart upload without asking again.
let s3Unavailable = false;
// Upload refs already in S3, per application + document, for the same File. The server keeps a
// pending upload when a save fails, so a retry (e.g. after a failed bank verification) does not
// upload the file again. Entries are dropped after a successful save (the server removes the
// pending object then) or when the server says a ref is no longer usable.
const uploadedRefs = new Map();
const refKey = (applicationId, document) => `${applicationId}|${document}`;

function requestUploadUrl(applicationId, document, file){
  return call(`/huf/applications/${encodeURIComponent(applicationId)}/documents/upload-url`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ document, contentType: contentTypeOf(file), size: file.size }),
  });
}

// S3 error responses are XML: <Error><Code>…</Code><Message>…</Message></Error>.
function s3Error(xhr){
  const text = xhr.responseText || '';
  const pick = (tag) => (text.match(new RegExp(`<${tag}>([^<]*)</${tag}>`)) || [])[1] || '';
  return { code: pick('Code'), message: pick('Message') };
}

// PUTs the file to the presigned URL with exactly the headers the server signed. XHR (not fetch)
// so upload progress can be reported. Content-Length is set by the browser from the file.
function putToS3(signed, file, onProgress){
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(signed.method || 'PUT', signed.upload_url);
    for (const [name, value] of Object.entries(signed.headers || {})) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) { onProgress?.(file.size); return resolve(); }
      const { code, message } = s3Error(xhr);
      const err = new Error(message || `Storage upload failed with status ${xhr.status}.`);
      err.status = xhr.status;
      // An expired presigned URL answers 403 AccessDenied "Request has expired".
      err.expired = xhr.status === 403 && /expired/i.test(message || code);
      reject(err);
    };
    xhr.onerror = () => reject(new Error('Network error while uploading to storage. Check the connection and try again.'));
    xhr.ontimeout = () => reject(new Error('The upload to storage timed out. Please try again.'));
    xhr.onabort = () => reject(new Error('The upload was cancelled.'));
    xhr.send(file);
  });
}

// Gets a presigned URL and uploads one document; returns its upload_ref, or null when the server
// has no S3 (multipart is used instead). An expired URL is replaced with a fresh one once.
async function uploadDocument(applicationId, document, file, onProgress){
  const label = S3_DOCUMENTS[document];
  for (let attempt = 0; ; attempt++) {
    let signed;
    try {
      signed = await requestUploadUrl(applicationId, document, file);
    } catch (e) {
      if (e.status === 501 || e.code === 'S3_NOT_CONFIGURED') { s3Unavailable = true; return null; }
      throw new Error(`${label}: ${e.message}`);
    }
    if (!signed?.upload_url || !signed?.upload_ref)
      throw new Error(`${label}: the server did not return an upload URL. Please try again.`);
    try {
      await putToS3(signed, file, onProgress);
      return signed.upload_ref;
    } catch (e) {
      if (e.expired && attempt === 0) { onProgress?.(0); continue; }
      throw new Error(e.expired
        ? `${label}: the upload link expired before the file was uploaded. Please try again.`
        : `${label} could not be uploaded: ${e.message}`);
    }
  }
}

// Messages from POST /stage that mean an s3_uploads ref can no longer be used (missing, expired
// or not valid): the documents are then uploaded again and the save is retried once.
const STALE_UPLOAD = /upload reference is not valid|not found or has expired|upload it again/i;

// Saves one completed RM section. The first save (Contact & PAN) creates the application and
// returns its application_id; every later save sends that id so the same record is updated.
// `files` is a list of [fieldName, File]; co-parcener signatures use "signature:<id>".
// Once the application exists, documents are uploaded straight to S3 (presigned URL) and only
// their upload_ref is sent in s3_uploads; signatures, and every file when the server has no S3,
// stay in the multipart body. The first Contact & PAN save has no application id, so it is
// always multipart. `onProgress({loaded, total})` reports the S3 upload in bytes.
export async function saveHufStage(stage, application, files, applicationId, { onProgress } = {}){
  for (let attempt = 0; ; attempt++) {
    const direct = applicationId && !s3Unavailable ? files.filter(([field]) => S3_DOCUMENTS[field]) : [];
    const refs = {};
    const used = [];
    if (direct.length) {
      const total = direct.reduce((sum, [, file]) => sum + file.size, 0);
      const loaded = {};
      const report = () => onProgress?.({ loaded: Object.values(loaded).reduce((a, b) => a + b, 0), total });
      for (const [field, file] of direct) {
        const key = refKey(applicationId, field);
        const cached = uploadedRefs.get(key);
        let ref = cached?.file === file ? cached.ref : null;
        if (!ref) {
          ref = await uploadDocument(applicationId, field, file, (n) => { loaded[field] = n; report(); });
          if (!ref) break; // no S3 on this server: everything goes as multipart below
          uploadedRefs.set(key, { file, ref });
        }
        loaded[field] = file.size;
        report();
        refs[field] = { upload_ref: ref, file_name: file.name };
        used.push(key);
      }
      if (s3Unavailable) { for (const k of Object.keys(refs)) delete refs[k]; used.length = 0; }
    }

    const fd = new FormData();
    fd.append('stage', stage);
    if (applicationId) fd.append('application_id', applicationId);
    fd.append('application', JSON.stringify(application));
    for (const [field, file] of files) if (!refs[field]) fd.append(field, file);
    if (Object.keys(refs).length) fd.append('s3_uploads', JSON.stringify(refs));
    try {
      const result = await call('/huf/applications/stage', {method:'POST', body:fd});
      used.forEach((k) => uploadedRefs.delete(k)); // the server moved (and removed) the pending uploads
      return result;
    } catch (e) {
      if (used.length && STALE_UPLOAD.test(e.message)) {
        used.forEach((k) => uploadedRefs.delete(k));
        if (attempt === 0) continue; // upload the documents again and retry the save once
      }
      throw e;
    }
  }
}
// Name on the PAN (ITR name) from Setu: kind "huf" (HUF PAN) or "karta" (Karta PAN).
export function getPanName(kind, pan, signal){
  return call(`/huf/applications/pan/verify-${kind}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pan, consent: 'Y' }),
    signal,
  });
}

// Bank name, branch, address and MICR for an IFSC (bank_master in the master database).
export function getBankByIfsc(ifsc){
  return call(`/huf/applications/bank/ifsc/${encodeURIComponent(ifsc)}`);
}
// All sections saved: email the client link.
export function submitHufApplication(id){
  return call(`/huf/applications/${encodeURIComponent(id)}/submit`, {method:'POST'});
}
export function resendClientLink(id){
  return call(`/huf/applications/${encodeURIComponent(id)}/resend-link`, {method:'POST'});
}
