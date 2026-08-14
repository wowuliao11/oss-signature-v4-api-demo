const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

function loadEnv(file = path.join(__dirname, ".env")) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(
      /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/,
    );
    if (!match || match[1].startsWith("#")) continue;
    const value = match[2].replace(/^(['"])(.*)\1$/, "$2");
    if (process.env[match[1]] === undefined) process.env[match[1]] = value;
  }
}

loadEnv();

for (const name of [
  "OSS_REGION",
  "OSS_BUCKET",
  "OSS_ENDPOINT",
  "OSS_ACCESS_KEY_ID",
  "OSS_ACCESS_KEY_SECRET",
]) {
  if (!process.env[name])
    throw new Error(`Missing environment variable: ${name}`);
}

const port = Number(process.env.PORT || 3001);
const bucket = process.env.OSS_BUCKET;
const region = process.env.OSS_REGION;
const endpoint = process.env.OSS_ENDPOINT.replace(/^https?:\/\//, "").replace(
  /\/$/,
  "",
);
if (region.startsWith("oss-"))
  throw new Error(
    "OSS_REGION must be cn-xxx, not the endpoint prefix oss-cn-xxx",
  );
const endpointRegion = endpoint.match(/^oss-(cn-[^.]+)\./)?.[1];
if (endpointRegion && endpointRegion !== region) {
  throw new Error(
    `OSS_REGION (${region}) does not match OSS_ENDPOINT (${endpoint})`,
  );
}
const accessKeyId = process.env.OSS_ACCESS_KEY_ID;
const accessKeySecret = process.env.OSS_ACCESS_KEY_SECRET;
const tasks = new Map();
const debug = (event, data = {}) =>
  console.log(`[OSS-V4-DEBUG] ${event}`, JSON.stringify(data));

const sha256 = (value) =>
  crypto.createHash("sha256").update(value).digest("hex");
const hmac = (key, value) =>
  crypto.createHmac("sha256", key).update(value).digest();
const encode = (value) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const encodePath = (value) => `/${value.split("/").map(encode).join("/")}`;

function canonicalQuery(query) {
  return Object.entries(query)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) =>
      value === null ? encode(key) : `${encode(key)}=${encode(value)}`,
    )
    .join("&");
}

function canonicalRequest(method, objectKey, query, headers) {
  const canonicalHeaders = Object.entries(headers)
    .map(([key, value]) => [key.toLowerCase(), String(value).trim()])
    .sort(([a], [b]) => a.localeCompare(b));

  return [
    method.toUpperCase(),
    encodePath(`${bucket}/${objectKey}`),
    canonicalQuery(query),
    canonicalHeaders.map(([key, value]) => `${key}:${value}\n`).join(""),
    "",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
}

function signRequest(method, objectKey, query, extraHeaders = {}) {
  const now = new Date();
  const date = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const shortDate = date.slice(0, 8);
  const headers = {
    "x-oss-date": date,
    "x-oss-content-sha256": "UNSIGNED-PAYLOAD",
    ...extraHeaders,
  };
  const request = canonicalRequest(method, objectKey, query, headers);
  const scope = `${shortDate}/${region}/oss/aliyun_v4_request`;
  const stringToSign = `OSS4-HMAC-SHA256\n${date}\n${scope}\n${sha256(request)}`;
  const signingKey = hmac(
    hmac(hmac(hmac(`aliyun_v4${accessKeySecret}`, shortDate), region), "oss"),
    "aliyun_v4_request",
  );
  const signature = crypto
    .createHmac("sha256", signingKey)
    .update(stringToSign)
    .digest("hex");
  const authorization = `OSS4-HMAC-SHA256 Credential=${accessKeyId}/${scope},Signature=${signature}`;

  const queryString = canonicalQuery(query);
  return {
    url: `https://${bucket}.${endpoint}${encodePath(objectKey)}${queryString ? `?${queryString}` : ""}`,
    headers: { ...headers, Authorization: authorization },
  };
}

function json(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function readJson(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : {};
}

function safeExtension(fileName) {
  return path
    .extname(String(fileName || ""))
    .replace(/[^a-zA-Z0-9.]/g, "")
    .slice(0, 10);
}

async function createTask(req, res) {
  const input = await readJson(req);
  const taskId = crypto.randomUUID();
  const objectKey = `uploads/demo-user/${taskId}/${crypto.randomUUID()}${safeExtension(input.fileName)}`;
  tasks.set(taskId, { taskId, objectKey });
  debug("upload-task-created", {
    taskId,
    objectKey,
    fileName: input.fileName,
    size: input.size,
  });
  const signed = signRequest("POST", objectKey, { uploads: null });
  debug("init-signed", {
    taskId,
    method: "POST",
    url: signed.url,
    headerNames: Object.keys(signed.headers),
  });
  json(res, 200, {
    taskId,
    objectKey,
    ...signed,
  });
}

async function signPart(req, res) {
  const input = await readJson(req);
  const task = tasks.get(input.taskId);
  if (!task || !input.uploadId || !Number.isInteger(input.partNumber))
    return json(res, 400, { message: "invalid upload task" });
  const signed = signRequest("PUT", task.objectKey, {
    partNumber: String(input.partNumber),
    uploadId: input.uploadId,
  });
  debug("part-signed", {
    taskId: task.taskId,
    uploadId: input.uploadId,
    partNumber: input.partNumber,
    method: "PUT",
    url: signed.url,
    headerNames: Object.keys(signed.headers),
  });
  json(res, 200, signed);
}

async function signComplete(req, res) {
  const input = await readJson(req);
  const task = tasks.get(input.taskId);
  if (
    !task ||
    !input.uploadId ||
    !Array.isArray(input.parts) ||
    input.parts.length === 0
  )
    return json(res, 400, { message: "invalid complete request" });
  const parts = input.parts
    .map((part) => ({ number: Number(part.number), etag: String(part.etag) }))
    .sort((a, b) => a.number - b.number);
  const xml = `<CompleteMultipartUpload>${parts.map((part) => `<Part><PartNumber>${part.number}</PartNumber><ETag>${escapeXml(part.etag)}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
  const signed = signRequest(
    "POST",
    task.objectKey,
    { uploadId: input.uploadId },
    { "content-type": "application/xml" },
  );
  debug("complete-signed", {
    taskId: task.taskId,
    uploadId: input.uploadId,
    parts: parts.map((part) => ({ number: part.number, etag: part.etag })),
    method: "POST",
    url: signed.url,
  });
  json(res, 200, { body: xml, ...signed });
}

async function signAbort(req, res) {
  const input = await readJson(req);
  const task = tasks.get(input.taskId);
  if (!task || !input.uploadId)
    return json(res, 400, { message: "invalid upload task" });
  const signed = signRequest("DELETE", task.objectKey, {
    uploadId: input.uploadId,
  });
  debug("abort-signed", {
    taskId: task.taskId,
    uploadId: input.uploadId,
    method: "DELETE",
    url: signed.url,
  });
  json(res, 200, signed);
}

function escapeXml(value) {
  return value.replace(
    /[<>&'\"]/g,
    (character) =>
      ({
        "<": "&lt;",
        ">": "&gt;",
        "&": "&amp;",
        "'": "&apos;",
        '"': "&quot;",
      })[character],
  );
}

const publicDir = path.join(__dirname, "public");
const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "POST" && req.url === "/api/upload/init")
      return await createTask(req, res);
    if (req.method === "POST" && req.url === "/api/upload/sign-part")
      return await signPart(req, res);
    if (req.method === "POST" && req.url === "/api/upload/sign-complete")
      return await signComplete(req, res);
    if (req.method === "POST" && req.url === "/api/upload/sign-abort")
      return await signAbort(req, res);
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(fs.readFileSync(path.join(publicDir, "index.html")));
    }
    res.writeHead(404);
    res.end("Not found");
  } catch (error) {
    console.error(error);
    json(res, 500, { message: error.message });
  }
});

server.listen(port, () => console.log(`http://localhost:${port}`));
